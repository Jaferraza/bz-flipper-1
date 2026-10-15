/**
 * Upstream-to-domain adapter — 1:1 port of `app/bazaar_adapter.py`.
 *
 * Behaviour is pinned by `fixtures/golden/adapt_mock.json`,
 * `fixtures/golden/adapt_edge.json`, `fixtures/golden/adapt_live.json`,
 * `fixtures/golden/order_book.json`, `fixtures/golden/display_names.json` and
 * `fixtures/golden/state_hash.json`.
 */

import { dumpsLikePython, isoUtc, pythonFloatRepr, toFloatOrNull, toIntOrNull } from './numeric';
import { deriveDisplayName } from './display-name';
import { computeMetrics } from './profit';
import type { BazaarItemReply, BazaarItemState, StateHashInput } from './models';

// Re-exported so existing callers can keep importing them from the adapter.
export { deriveDisplayName };
export type { StateHashInput };

export interface BestOrderBook {
  bestBuyPrice: number | null;
  bestBuyQuantity: number | null;
  bestSellPrice: number | null;
  bestSellQuantity: number | null;
}

interface NormalisedEntry {
  price: number;
  quantity: number | null;
}

/**
 * Narrows `buyTopEntries` / `sellTopEntries` into entries that carry a usable
 * price. Entries that are not objects, have no `price`, or have a `null` price
 * are dropped, exactly as the Python list comprehension did.
 */
function normaliseEntries(raw: unknown): NormalisedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalisedEntry[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (!('price' in record)) continue;
    if (record.price === null || record.price === undefined) continue;
    const price = toFloatOrNull(record.price);
    if (price === null) continue;
    out.push({ price, quantity: toIntOrNull(record.quantity) });
  }
  return out;
}

/**
 * `extract_best_order_book` — highest buy bid, lowest sell ask.
 *
 * Index 0 is deliberately not trusted: `max`/`min` are used because the upstream
 * ordering ("highest price first" / "lowest price first") is a documentation
 * claim, not something correctness may depend on. Goldens confirm the live API
 * does sort them, so this is defensive rather than load-bearing.
 *
 * Python's `max`/`min` return the FIRST maximal element on ties; the strict
 * `>` / `<` comparisons below reproduce that.
 */
export function extractBestOrderBook(
  buyEntries: unknown,
  sellEntries: unknown,
): BestOrderBook {
  let bestBuyPrice: number | null = null;
  let bestBuyQuantity: number | null = null;
  let bestSellPrice: number | null = null;
  let bestSellQuantity: number | null = null;

  const buys = normaliseEntries(buyEntries);
  if (buys.length > 0) {
    let best = buys[0]!;
    for (const candidate of buys) {
      if (candidate.price > best.price) best = candidate;
    }
    bestBuyPrice = best.price;
    bestBuyQuantity = best.quantity;
  }

  const sells = normaliseEntries(sellEntries);
  if (sells.length > 0) {
    let best = sells[0]!;
    for (const candidate of sells) {
      if (candidate.price < best.price) best = candidate;
    }
    bestSellPrice = best.price;
    bestSellQuantity = best.quantity;
  }

  return { bestBuyPrice, bestBuyQuantity, bestSellPrice, bestSellQuantity };
}

/**
 * Canonical JSON payload for the state hash.
 *
 * Python's `json.dumps` distinguishes int from float, and this project's hash
 * payload contains both kinds of field. JavaScript has a single `number` type
 * where `2000` and `2000.0` are the same value, so the distinction cannot be
 * recovered from the value alone — it is applied here according to which field
 * it is, mirroring the coercions in the Flask adapter (`float` for prices,
 * `int` for volumes). See `StateHashInput` in `models.ts`.
 *
 * Exported so the parity tests can assert the exact bytes that get hashed.
 */
export function stateHashPayload(input: StateHashInput): string {
  const priceRepr = (value: number | null): string =>
    value === null ? 'null' : pythonFloatRepr(value);
  const intRepr = (value: number | null): string => (value === null ? 'null' : String(value));

  // Keys are written in Python's `sort_keys=True` order.
  return (
    '{' +
    `"buy_order_price": ${priceRepr(input.buyOrderPrice)}, ` +
    `"buy_volume": ${intRepr(input.buyVolume)}, ` +
    `"item_id": ${dumpsLikePython(input.itemId, false)}, ` +
    `"sell_offer_price": ${priceRepr(input.sellOfferPrice)}, ` +
    `"sell_volume": ${intRepr(input.sellVolume)}` +
    '}'
  );
}

/**
 * `compute_state_hash` — SHA-256 hex of `json.dumps(payload, sort_keys=True)`.
 *
 * Scope is deliberate and load-bearing: ONLY these five fields participate, so a
 * change in `weeklyAveragePrice`, `bestBuyQuantity` or `bestSellQuantity` alone
 * writes no history row. The id is part of the payload, so the hash is
 * case-sensitive (docs/PARITY.md §8).
 */
export async function computeStateHash(input: StateHashInput): Promise<string> {
  const payload = stateHashPayload(input);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface AdaptOptions {
  taxRate?: number;
  enableHeuristicProfitPerHour?: boolean;
  heuristicVolumeWindowHours?: number;
  /** Injected clock for deterministic tests; defaults to now. */
  fetchTime?: Date;
}

export interface AdaptedItem {
  state: BazaarItemState;
  /**
   * The exact payload the hash was computed from. The refresher persists this
   * alongside the row so a re-hash of the stored columns can be compared for
   * equality without having to reconstruct Python's int/float distinction.
   */
  hashInput: StateHashInput;
}

/**
 * `adapt_bazaar_item` — maps a `BazaarItemReply` onto the domain state.
 *
 * `stateHash` is computed asynchronously (Web Crypto). A payload whose `itemId`
 * is absent adapts to an empty-string id, as the Python
 * `str(payload.get("itemId", ""))` did.
 */
export async function adaptBazaarItem(
  payload: BazaarItemReply,
  options: AdaptOptions = {},
): Promise<BazaarItemState> {
  return (await adaptBazaarItemDetailed(payload, options)).state;
}

/** `adaptBazaarItem` plus the hash input, for callers that persist it. */
export async function adaptBazaarItemDetailed(
  payload: BazaarItemReply,
  options: AdaptOptions = {},
): Promise<AdaptedItem> {
  const {
    taxRate = 0.01,
    enableHeuristicProfitPerHour = false,
    heuristicVolumeWindowHours = 1.0,
    fetchTime,
  } = options;

  const itemId = payload.itemId === undefined || payload.itemId === null
    ? ''
    : String(payload.itemId);
  const displayName = deriveDisplayName(itemId);

  const orderBook = extractBestOrderBook(payload.buyTopEntries, payload.sellTopEntries);
  const buyVolume = toIntOrNull(payload.buyVolume);
  const sellVolume = toIntOrNull(payload.sellVolume);
  const weeklyAveragePrice = toFloatOrNull(payload.weeklyAveragePrice);

  const metrics = computeMetrics({
    buyOrderPrice: orderBook.bestBuyPrice,
    sellOfferPrice: orderBook.bestSellPrice,
    taxRate,
    bestBuyQuantity: orderBook.bestBuyQuantity,
    bestSellQuantity: orderBook.bestSellQuantity,
    buyVolume,
    sellVolume,
    enableHeuristicProfitPerHour,
    heuristicVolumeWindowHours,
  });

  const hashInput: StateHashInput = {
    itemId,
    buyOrderPrice: orderBook.bestBuyPrice,
    sellOfferPrice: orderBook.bestSellPrice,
    buyVolume,
    sellVolume,
  };
  const stateHash = await computeStateHash(hashInput);

  const isoFetchTime = isoUtc(fetchTime ?? new Date());

  return {
    hashInput,
    state: {
      itemId,
      displayName,
      buyOrderPrice: orderBook.bestBuyPrice,
      sellOfferPrice: orderBook.bestSellPrice,
      bestBuyQuantity: orderBook.bestBuyQuantity,
      bestSellQuantity: orderBook.bestSellQuantity,
      buyVolume,
      sellVolume,
      weeklyAveragePrice,
      spread: metrics.spread,
      taxAmount: metrics.taxAmount,
      profitPerFlip: metrics.profitPerFlip,
      roiPercent: metrics.roiPercent,
      profitPerHour: metrics.profitPerHour,
      candidateQuantity: metrics.candidateQuantity,
      requiredBudget: metrics.requiredBudget,
      stateHash,
      lastUpdated: isoFetchTime,
      stale: false,
    },
  };
}
