/**
 * Money math — 1:1 port of `app/profit.py`.
 *
 * The parity contract (docs/PARITY.md §5), all of which is pinned by
 * `fixtures/golden/profit.json`:
 *
 *   * `round_decimal` is Python's `Decimal.quantize(..., ROUND_HALF_UP)` at
 *     2 places. `Number.prototype.toFixed` does NOT match (round-half-to-even
 *     and binary-representation effects), so `big.js` is configured with
 *     `Big.RM = 1`.
 *   * Inputs enter as `Decimal(str(x))` — the shortest round-trip decimal of the
 *     double — which is what `big.js` does when constructed from a string.
 *   * Tax is charged on the GROSS sell price, not on the spread.
 *   * ROI uses the UNROUNDED profit, not the rounded `profitPerFlip`.
 */

import Big from 'big.js';
import type { BazaarItemState } from './models';

Big.RM = Big.roundHalfUp;
Big.DP = 40;
Big.NE = -40;
Big.PE = 40;

/** `Decimal(str(value))`: exact decimal of the double's shortest repr. */
export function toDecimal(value: number | null): Big | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) return null;
  return new Big(pythonNumberString(value));
}

/**
 * `String(x)` for a finite double is the shortest round-trip representation,
 * the same digits Python's `repr` produces. Whole values need no special case
 * here: `new Big('51924')` is exact either way.
 */
function pythonNumberString(value: number): string {
  return String(value);
}

export interface ComputedMetrics {
  spread: number | null;
  taxAmount: number | null;
  profitPerFlip: number | null;
  roiPercent: number | null;
  profitPerHour: number | null;
  candidateQuantity: number | null;
  requiredBudget: number | null;
}

const EMPTY_METRICS: ComputedMetrics = {
  spread: null,
  taxAmount: null,
  profitPerFlip: null,
  roiPercent: null,
  profitPerHour: null,
  candidateQuantity: null,
  requiredBudget: null,
};

/** `round_decimal(val, places)` — ROUND_HALF_UP to `places` decimals. */
export function roundDecimal(value: Big | null, places = 2): number | null {
  if (value === null) return null;
  const quantised = value.round(places, Big.roundHalfUp);
  return Number(quantised.toString());
}

export interface ComputeMetricsInput {
  buyOrderPrice: number | null;
  sellOfferPrice: number | null;
  taxRate?: number;
  bestBuyQuantity?: number | null;
  bestSellQuantity?: number | null;
  buyVolume?: number | null;
  sellVolume?: number | null;
  enableHeuristicProfitPerHour?: boolean;
  heuristicVolumeWindowHours?: number;
}

export function computeMetrics(input: ComputeMetricsInput): ComputedMetrics {
  const {
    buyOrderPrice,
    sellOfferPrice,
    taxRate = 0.01,
    bestBuyQuantity = null,
    bestSellQuantity = null,
    buyVolume = null,
    sellVolume = null,
    enableHeuristicProfitPerHour = false,
    heuristicVolumeWindowHours = 1.0,
  } = input;

  if (buyOrderPrice === null || buyOrderPrice === undefined) return { ...EMPTY_METRICS };
  if (sellOfferPrice === null || sellOfferPrice === undefined) return { ...EMPTY_METRICS };

  const buyDecimal = toDecimal(buyOrderPrice);
  const sellDecimal = toDecimal(sellOfferPrice);
  const taxRateDecimal = toDecimal(taxRate);
  if (buyDecimal === null || sellDecimal === null || taxRateDecimal === null) {
    return { ...EMPTY_METRICS };
  }

  const spreadDecimal = sellDecimal.minus(buyDecimal);
  const taxAmountDecimal = sellDecimal.times(taxRateDecimal);
  const profitDecimal = spreadDecimal.minus(taxAmountDecimal);

  const spread = roundDecimal(spreadDecimal, 2);
  const taxAmount = roundDecimal(taxAmountDecimal, 2);
  const profitPerFlip = roundDecimal(profitDecimal, 2);

  // ROI guard: buy <= 0 has no meaningful return, and must not divide by zero.
  let roiPercent: number | null = null;
  if (buyDecimal.lte(0)) {
    roiPercent = null;
  } else {
    const roiDecimal = profitDecimal.div(buyDecimal).times(100);
    roiPercent = roundDecimal(roiDecimal, 2);
  }

  // Candidate quantity and required budget. Note the branch order: a usable buy
  // quantity alone is enough to size a purchase, and a buy quantity that is
  // present but <= 0 blocks both branches.
  let candidateQuantity: number | null = null;
  let requiredBudget: number | null = null;
  const hasBuy = bestBuyQuantity !== null && bestBuyQuantity !== undefined;
  const hasSell = bestSellQuantity !== null && bestSellQuantity !== undefined;

  if (hasBuy && hasSell && bestBuyQuantity! > 0 && bestSellQuantity! > 0) {
    candidateQuantity = Math.min(bestBuyQuantity!, bestSellQuantity!);
    requiredBudget = roundDecimal(buyDecimal.times(candidateQuantity), 2);
  } else if (hasBuy && bestBuyQuantity! > 0) {
    candidateQuantity = bestBuyQuantity!;
    requiredBudget = roundDecimal(buyDecimal.times(candidateQuantity), 2);
  }

  // Profit per hour: opt-in heuristic, off by default.
  let profitPerHour: number | null = null;
  if (enableHeuristicProfitPerHour && heuristicVolumeWindowHours > 0) {
    if (
      buyVolume !== null &&
      buyVolume !== undefined &&
      sellVolume !== null &&
      sellVolume !== undefined &&
      profitPerFlip !== null
    ) {
      const minVolume = Math.min(buyVolume, sellVolume);
      const flipsPerHour = new Big(String(minVolume)).div(
        String(heuristicVolumeWindowHours),
      );
      profitPerHour = roundDecimal(profitDecimal.times(flipsPerHour), 2);
    }
  }

  return {
    spread,
    taxAmount,
    profitPerFlip,
    roiPercent,
    profitPerHour,
    candidateQuantity,
    requiredBudget,
  };
}

/**
 * `is_good_buy_suggestion` — excludes an item when a side is missing, profit is
 * non-positive, or a supplied threshold is not met.
 */
export function isGoodBuySuggestion(
  item: Pick<
    BazaarItemState,
    | 'buyOrderPrice'
    | 'sellOfferPrice'
    | 'profitPerFlip'
    | 'buyVolume'
    | 'sellVolume'
    | 'requiredBudget'
  >,
  options: {
    minProfit?: number | null;
    minVolume?: number | null;
    budgetCap?: number | null;
  } = {},
): boolean {
  const { minProfit = null, minVolume = null, budgetCap = null } = options;

  if (item.buyOrderPrice === null || item.sellOfferPrice === null) return false;
  if (item.profitPerFlip === null || item.profitPerFlip <= 0) return false;

  if (minProfit !== null && item.profitPerFlip < minProfit) return false;

  if (minVolume !== null) {
    const itemVolume = Math.min(item.buyVolume ?? 0, item.sellVolume ?? 0);
    if (itemVolume < minVolume) return false;
  }

  if (budgetCap !== null && item.requiredBudget !== null) {
    if (item.requiredBudget > budgetCap) return false;
  }

  return true;
}

/** Matches Python's `-1e12` / `-1` sentinels for "missing". */
const NULL_PROFIT_SENTINEL = -1e12;
const NULL_VOLUME_SENTINEL = -1;

/**
 * `rank_items` — deterministic flip ranking:
 *   1. profit desc (nulls last)
 *   2. roi desc (nulls last)
 *   3. sell volume desc (nulls last)
 *   4. item_id asc
 *
 * `item_id` is compared by code unit, matching Python's `str` ordering for the
 * ASCII lowercase ids in play.
 */
export function rankItems(items: readonly BazaarItemState[]): BazaarItemState[] {
  return [...items].sort((a, b) => {
    const profitA = a.profitPerFlip ?? NULL_PROFIT_SENTINEL;
    const profitB = b.profitPerFlip ?? NULL_PROFIT_SENTINEL;
    if (profitA !== profitB) return profitB - profitA;

    const roiA = a.roiPercent ?? NULL_PROFIT_SENTINEL;
    const roiB = b.roiPercent ?? NULL_PROFIT_SENTINEL;
    if (roiA !== roiB) return roiB - roiA;

    const volumeA = a.sellVolume ?? NULL_VOLUME_SENTINEL;
    const volumeB = b.sellVolume ?? NULL_VOLUME_SENTINEL;
    if (volumeA !== volumeB) return volumeB - volumeA;

    return a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;
  });
}

/**
 * Python's built-in `round(x, 2)` — banker's rounding — used by the lookback
 * diff in `services.py`. Deliberately NOT `roundDecimal`: docs/PARITY.md §9
 * records that the same codebase used two different rounding rules and the port
 * preserves both.
 */
export function bankersRound(value: number, places = 2): number {
  if (!Number.isFinite(value)) return value;
  // Construct from the full decimal expansion of the double so the rounding
  // decision sees the same exact value Python's round() does, rather than a
  // `value * 100` product that misjudges exact halves (2.675 * 100 is
  // 267.49999999999997).
  const exact = new Big(value.toPrecision(21)).round(places, Big.roundHalfEven);
  return Number(exact.toString());
}
