/**
 * Domain models — the TypeScript mirror of `app/models.py`.
 *
 * Wire field names are camelCase and must not change: they are the contract the
 * vanilla-JS frontend and the golden fixtures in `fixtures/golden/` rely on.
 */

/** `status` column values for `item_state`. */
export type ItemStatus =
  | 'pending'
  | 'ok'
  | 'stale'
  | 'not_populated'
  | 'invalid'
  | 'error';

/**
 * Mirror of the Python `BazaarItemState` dataclass. Optional fields are
 * `null` rather than absent, matching the JSON the Flask app emitted.
 */
export interface BazaarItemState {
  itemId: string;
  displayName: string;
  buyOrderPrice: number | null;
  sellOfferPrice: number | null;
  bestBuyQuantity: number | null;
  bestSellQuantity: number | null;
  buyVolume: number | null;
  sellVolume: number | null;
  weeklyAveragePrice: number | null;
  spread: number | null;
  taxAmount: number | null;
  profitPerFlip: number | null;
  roiPercent: number | null;
  profitPerHour: number | null;
  candidateQuantity: number | null;
  requiredBudget: number | null;
  stateHash: string;
  /** ISO 8601 UTC, or '' when never fetched (Python used an empty string). */
  lastUpdated: string;
  stale: boolean;
}

/** A single row of the upstream `TopEntry` schema. */
export interface TopEntry {
  price: number;
  quantity: number | null;
  orderCount?: number | null;
}

/**
 * Upstream `BazaarItemReply` (`GET /v1/skyblock/bazaar/{itemId}/details`).
 * Fields are typed loosely on purpose: this is untrusted input and is narrowed
 * by the hand-written type guards in `api-client.ts`, never trusted directly.
 */
export interface BazaarItemReply {
  success?: unknown;
  itemId?: unknown;
  buyTopEntries?: unknown;
  sellTopEntries?: unknown;
  buyVolume?: unknown;
  sellVolume?: unknown;
  weeklyAveragePrice?: unknown;
  [key: string]: unknown;
}

/** `GET /api/market` response envelope. */
export interface MarketPayload {
  generatedAt: string;
  lastRefreshAt: string;
  nextRefreshAt: string;
  stale: boolean;
  refreshInProgress: boolean;
  versionHash: string;
  totalCount: number;
  lookbackWindow: string;
  items: MarketItem[];
}

/** A `/api/market` row: `BazaarItemState` plus the per-request derived fields. */
export interface MarketItem extends BazaarItemState {
  isFavorite: boolean;
  priceChange: number | null;
  priceChangePercent: number | null;
  volumeChange: number | null;
}

/** One point in `/api/history/{item}` and the detail view's chart series. */
export interface HistoryPoint {
  capturedAt: number;
  buyOrderPrice: number | null;
  sellOfferPrice: number | null;
  buyVolume: number | null;
  sellVolume: number | null;
  profitPerFlip: number | null;
  roiPercent: number | null;
}

/** `/api/status` response. Superset of the Flask shape (plan §10). */
export interface StatusPayload {
  generatedAt: string;
  lastRefreshAt: string | null;
  nextRefreshAt: string;
  stale: boolean;
  refreshInProgress: boolean;
  versionHash: string;
  totalItems: number;
  activeItems: number;
  staleItems: number;
  queueProgress: { completed: number; total: number; currentItem: string };
  totalCycles: number;
  successfulCycles: number;
  failedCycles: number;
  // --- added by the hosted design ---
  warmup: boolean;
  itemsPerTick: number;
  estimatedCycleSeconds: number;
  oldestItemAgeSeconds: number | null;
  windowUsed: number;
  windowMax: number;
  upstreamAuthFailed: boolean;
  backoffUntil: number | null;
  refresherEnabled: boolean;
}

/** The exact `disclaimer` string the Flask detail route returned. */
export const DETAIL_DISCLAIMER =
  'Net profit = sell offer - buy order - 1% tax on sale proceeds. ' +
  "Profit/hour is unavailable until the API's volume time basis is confirmed.";

/**
 * The five fields that participate in `state_hash`.
 *
 * Lives here rather than in `bazaar-adapter.ts` so `store.ts` can reference it
 * without importing the adapter, which would form a module cycle.
 *
 * The int/float distinction is load-bearing and cannot be recovered from the
 * values: Python's `json.dumps` writes a float `2000.0` and an int `2000`
 * differently, but JavaScript has one `number` type where they are equal. So the
 * *field* decides the representation — prices are floats, volumes are ints —
 * mirroring the coercions in the Flask adapter (docs/PARITY.md §8).
 */
export interface StateHashInput {
  itemId: string;
  buyOrderPrice: number | null;
  sellOfferPrice: number | null;
  buyVolume: number | null;
  sellVolume: number | null;
}
