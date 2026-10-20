/**
 * Derived read paths — port of `app/services.py` against D1.
 *
 * The two behaviours most likely to be "cleaned up" by accident, and therefore
 * spelled out here (both pinned by fixtures/golden/market.json):
 *
 *  1. Sorting uses a `(has_value, value)` key, exactly as Python's tuple key did.
 *     A consequence is that `sort_dir=asc` puts MISSING values FIRST and `desc`
 *     puts them last — the opposite of the usual "nulls always last" instinct.
 *
 *  2. `sort_by=name` compares `displayName.toLowerCase()` and every unknown
 *     `sort_by` falls through to `profitPerFlip`. `sort_dir` is compared
 *     case-insensitively (`"DESC"` is descending) and anything else is ascending.
 *
 * The lookback diff applies Python's built-in `round()` — banker's rounding —
 * which is NOT the ROUND_HALF_UP used by `profit.ts`. Both rules existed in the
 * original and both are preserved (docs/PARITY.md §9).
 */

import { isGoodBuySuggestion } from './profit';
import { bankersRound } from './profit';
import { estimatedCycleSeconds } from './config';
import { isoUtcFromEpochSeconds } from './numeric';
import { rowToState, retentionFloor, type LookbackRow, type Store } from './store';
import { DETAIL_DISCLAIMER, type HistoryPoint, type MarketItem, type MarketPayload } from './models';

/** `window_seconds_map` from `services.py`, including its silent fallback. */
const LOOKBACK_WINDOWS: Record<string, number> = {
  last: 600,
  '1h': 3600,
  '24h': 86_400,
};

/** `get_history_series` adds `7d`; unknown windows fall back to 24h. */
const HISTORY_WINDOWS: Record<string, number> = {
  last: 600,
  '1h': 3600,
  '24h': 86_400,
  '7d': 7 * 86_400,
};

const DEFAULT_LOOKBACK_SECONDS = 3600;
const DEFAULT_HISTORY_SECONDS = 86_400;

export interface MarketQuery {
  search: string | null;
  sortBy: string;
  sortDir: string;
  minProfit: number | null;
  minVolume: number | null;
  budgetCap: number | null;
  favorites: string[];
  favoritesOnly: boolean;
  lookbackWindow: string;
}

export interface ServicesContext {
  store: Store;
  now: number;
  snapshotRetentionDays: number;
  /** Derived stale threshold; 0 means "cannot be stale by age yet". */
  staleAfterSeconds: number;
  /** Catalog size, for the derived cycle length in `nextRefreshAt`. */
  catalogSize: number;
  /** Steady-state items per tick, for the derived cycle length. */
  itemsPerTick: number;
}

/** Extract a numeric sort value, or undefined when the field is missing/unset. */
function numericSortValue(item: MarketItem, sortBy: string): number | string | undefined {
  switch (sortBy) {
    case 'roi':
      return item.roiPercent ?? undefined;
    case 'spread':
      return item.spread ?? undefined;
    case 'sell_price':
      return item.sellOfferPrice ?? undefined;
    case 'buy_price':
      return item.buyOrderPrice ?? undefined;
    case 'volume':
      return item.sellVolume ?? undefined;
    case 'profit_per_hour':
      return item.profitPerHour ?? undefined;
    case 'name':
      return item.displayName.toLowerCase();
    case 'profit':
    default:
      // Unknown sort_by falls through to profit, matching the Python else-branch.
      return item.profitPerFlip ?? undefined;
  }
}

function compareForSort(
  a: MarketItem,
  b: MarketItem,
  sortBy: string,
  descending: boolean,
): number {
  const keyA = numericSortValue(a, sortBy);
  const keyB = numericSortValue(b, sortBy);

  // The `(has_value, value)` tuple: presence decides first. In ascending order
  // Python's `False < True`, so a missing value sorts BEFORE a present one; the
  // descending flag then flips it so missing sorts AFTER. This is the source of
  // the "nulls first on asc, nulls last on desc" behaviour (docs/PARITY.md §6).
  const hasA = keyA !== undefined;
  const hasB = keyB !== undefined;
  if (hasA !== hasB) {
    const ascending = hasA ? 1 : -1;
    return descending ? -ascending : ascending;
  }
  // Both missing: equal, so the sort stays stable and preserves input order.
  if (!hasA) return 0;

  let comparison: number;
  if (typeof keyA === 'string' && typeof keyB === 'string') {
    comparison = keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  } else {
    const numA = keyA as number;
    const numB = keyB as number;
    comparison = numA < numB ? -1 : numA > numB ? 1 : 0;
  }
  return descending ? -comparison : comparison;
}

/**
 * The request-level stable sort from `DashboardService.get_market_data`.
 *
 * Exported (and pure) so the parity suite can run it against
 * `fixtures/golden/market.json` without standing up a D1 database.
 */
export function sortMarketItems(
  items: readonly MarketItem[],
  sortBy: string,
  sortDir: string,
): MarketItem[] {
  const descending = sortDir.toLowerCase() === 'desc';
  return [...items].sort((a, b) => compareForSort(a, b, sortBy, descending));
}

/**
 * `DashboardService.get_market_data`.
 *
 * Order of operations is preserved: favorites filter, then search, then the
 * threshold filter (which only runs when at least one threshold is set), then
 * the sort, then per-item lookback diffs.
 */
export async function getMarketData(
  context: ServicesContext,
  query: MarketQuery,
): Promise<MarketPayload> {
  const { store, now, snapshotRetentionDays, staleAfterSeconds } = context;

  const rawItems = await store.loadRankedItems();
  let items: MarketItem[] = rawItems.map((row) => {
    const state = rowToState(row, staleAfterSeconds, now);
    return {
      ...state,
      isFavorite: false,
      priceChange: null,
      priceChangePercent: null,
      volumeChange: null,
    };
  });

  const favoriteSet = new Set(query.favorites);

  // 1. favorites_only
  if (query.favoritesOnly) {
    items = items.filter((item) => favoriteSet.has(item.itemId));
  }

  // 2. search (substring, case-insensitive, trimmed)
  if (query.search !== null) {
    const needle = query.search.trim().toLowerCase();
    items = items.filter(
      (item) =>
        item.itemId.toLowerCase().includes(needle) ||
        item.displayName.toLowerCase().includes(needle),
    );
  }

  // 3. thresholds — skipped entirely when none was supplied
  if (query.minProfit !== null || query.minVolume !== null || query.budgetCap !== null) {
    items = items.filter((item) =>
      isGoodBuySuggestion(item, {
        minProfit: query.minProfit,
        minVolume: query.minVolume,
        budgetCap: query.budgetCap,
      }),
    );
  }

  // 4. sort. Stable sort over the ranked input order, so ties resolve exactly as
  //    Python's list.sort did (docs/PARITY.md §6).
  items = sortMarketItems(items, query.sortBy, query.sortDir);

  // 5. lookback diffs
  const windowSeconds = LOOKBACK_WINDOWS[query.lookbackWindow] ?? DEFAULT_LOOKBACK_SECONDS;
  const targetTime = now - windowSeconds;
  const lookback = await store.lookbackSnapshots(
    targetTime,
    retentionFloor(now, snapshotRetentionDays),
  );

  for (const item of items) {
    item.isFavorite = favoriteSet.has(item.itemId);
    applyLookbackDiff(item, lookback.get(item.itemId));
  }

  const versionHash = await computeVersionHash(rawItems.map((row) => ({
    itemId: row.item_id,
    stateHash: row.state_hash ?? '',
    status: row.status,
    lastSuccessAt: row.last_success_at,
  })));

  // `lastRefreshAt` is the newest successful fetch across the catalog.
  const newestSuccess = rawItems.reduce<number | null>((newest, row) => {
    if (row.last_success_at === null) return newest;
    if (newest === null || row.last_success_at > newest) return row.last_success_at;
    return newest;
  }, null);

  return {
    generatedAt: isoUtcFromEpochSeconds(now),
    lastRefreshAt: newestSuccess === null ? '' : isoUtcFromEpochSeconds(newestSuccess),
    // The Flask payload carried a TTL-derived `nextRefreshAt`. Under continuous
    // rotation there is no single next-refresh instant, so this reports the
    // derived cycle length as an offset: the moment the item fetched this tick
    // is expected to come round again.
    nextRefreshAt: isoUtcFromEpochSeconds(
      now + estimatedCycleSeconds(context.catalogSize, context.itemsPerTick),
    ),
    stale: newestSuccess === null,
    refreshInProgress: false,
    versionHash,
    totalCount: items.length,
    lookbackWindow: query.lookbackWindow,
    items,
  };
}

/** Apply the price/volume change fields for one item. */
function applyLookbackDiff(item: MarketItem, previous: LookbackRow | undefined): void {
  if (
    previous === undefined ||
    previous.sell_offer_price === null ||
    previous.sell_offer_price === undefined
  ) {
    item.priceChange = null;
    item.priceChangePercent = null;
    item.volumeChange = null;
    return;
  }

  const previousSell = previous.sell_offer_price;
  const currentSell = item.sellOfferPrice;

  if (currentSell !== null) {
    item.priceChange = bankersRound(currentSell - previousSell, 2);
    if (previousSell > 0) {
      item.priceChangePercent = bankersRound(((currentSell - previousSell) / previousSell) * 100, 2);
    } else {
      item.priceChangePercent = null;
    }
  } else {
    item.priceChange = null;
    item.priceChangePercent = null;
  }

  const previousVolume = previous.sell_volume;
  const currentVolume = item.sellVolume;
  if (previousVolume !== null && previousVolume !== undefined && currentVolume !== null) {
    item.volumeChange = currentVolume - previousVolume;
  } else {
    item.volumeChange = null;
  }
}

export interface VersionHashInput {
  itemId: string;
  stateHash: string;
  status: string;
  lastSuccessAt: number | null;
}

/**
 * Deterministic content hash for ETag/`versionHash`.
 *
 * Flask folded `last_refresh_at` (stamped at every publish) into its hash, so its
 * ETag rotated even when no price moved. Hashing the content instead means a
 * conditional request can actually return 304, which is what keeps the ~285-row
 * `/api/market` read off the D1 budget during the frontend's 5-minute polling.
 *
 * Format is preserved: 16 lowercase hex characters.
 */
export async function computeVersionHash(input: VersionHashInput[]): Promise<string> {
  const canonical = [...input]
    .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0))
    .map((item) => `${item.itemId}:${item.stateHash}:${item.status}:${item.lastSuccessAt ?? ''}`)
    .join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

/** `DashboardService.get_item_detail`. */
export async function getItemDetail(
  context: ServicesContext,
  itemId: string,
): Promise<Record<string, unknown> | null> {
  const { store, now, snapshotRetentionDays } = context;

  const row = await store.itemState(itemId);
  const windowSeconds = 7 * 86_400;
  const history = await store.historyForItem(
    itemId,
    Math.min(now - windowSeconds, retentionFloor(now, snapshotRetentionDays)),
  );

  let itemDict: Record<string, unknown> = {};
  if (row !== null) {
    itemDict = { ...rowToState(row, 0, now) } as unknown as Record<string, unknown>;
  } else {
    // DB fallback, matching the Flask miss path — including its quirk of using
    // the raw id as `displayName` rather than the derived name.
    const latest = await store.latestSnapshot(itemId);
    if (latest === null) return null;
    itemDict = {
      itemId,
      displayName: itemId,
      buyOrderPrice: latest.buy_order_price,
      sellOfferPrice: latest.sell_offer_price,
      buyVolume: latest.buy_volume,
      sellVolume: latest.sell_volume,
      spread: latest.spread,
      taxAmount: latest.tax_amount,
      profitPerFlip: latest.profit_per_flip,
      roiPercent: latest.roi_percent,
      stale: true,
    };
  }

  return {
    item: itemDict,
    history: history.map(toHistoryPoint),
    disclaimer: DETAIL_DISCLAIMER,
  };
}

/** `DashboardService.get_history_series`. Unknown items return an empty list. */
export async function getHistorySeries(
  context: ServicesContext,
  itemId: string,
  window: string,
): Promise<{ itemId: string; window: string; points: HistoryPoint[] }> {
  const { store, now, snapshotRetentionDays } = context;
  const windowSeconds = HISTORY_WINDOWS[window] ?? DEFAULT_HISTORY_SECONDS;
  const floor = retentionFloor(now, snapshotRetentionDays);
  const cutoff = Math.max(now - windowSeconds, floor);
  const rows = await store.historyForItem(itemId, cutoff);
  return { itemId, window, points: rows.map(toHistoryPoint) };
}

/** Wire shape for a history point; field names match the Flask payload. */
export function toHistoryPoint(row: {
  captured_at: number;
  buy_order_price: number | null;
  sell_offer_price: number | null;
  buy_volume: number | null;
  sell_volume: number | null;
  profit_per_flip: number | null;
  roi_percent: number | null;
}): HistoryPoint {
  return {
    capturedAt: row.captured_at,
    buyOrderPrice: row.buy_order_price,
    sellOfferPrice: row.sell_offer_price,
    buyVolume: row.buy_volume,
    sellVolume: row.sell_volume,
    profitPerFlip: row.profit_per_flip,
    roiPercent: row.roi_percent,
  };
}
