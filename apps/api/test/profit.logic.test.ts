/**
 * Golden parity: `profit.ts` vs the recorded Flask output.
 *
 * A failure here means the port changed a number, which is the single most
 * likely way this migration silently corrupts stored data.
 */

import { describe, expect, it } from 'vitest';
import { bankersRound, computeMetrics, isGoodBuySuggestion, rankItems } from '../src/profit';
import type { BazaarItemState } from '../src/models';
import { loadGolden } from './fixtures';
import type { ProfitGolden } from './fixtures';

interface NullableNumericFields {
  spread: number | null;
  taxAmount: number | null;
  profitPerFlip: number | null;
  roiPercent: number | null;
  profitPerHour: number | null;
  candidateQuantity: number | null;
  requiredBudget: number | null;
}

function expectMetricsEqual(actual: NullableNumericFields, expected: NullableNumericFields) {
  for (const key of Object.keys(expected) as (keyof NullableNumericFields)[]) {
    const want = expected[key];
    const got = actual[key];
    if (want === null) {
      expect(got, `${key} should be null`).toBeNull();
    } else {
      expect(got, `${key} should not be null`).not.toBeNull();
      expect(got, `${key} value`).toBeCloseTo(want, 10);
    }
  }
}

describe('computeMetrics golden parity', () => {
  const golden = loadGolden<ProfitGolden>('profit');

  it('has a fixture for every case', () => {
    expect(golden.cases.length).toBeGreaterThan(25);
  });

  for (const testCase of golden.cases) {
    it(`matches Flask for ${testCase.name}`, () => {
      const actual = computeMetrics({
        buyOrderPrice: testCase.input.buyOrderPrice,
        sellOfferPrice: testCase.input.sellOfferPrice,
        taxRate: testCase.input.taxRate,
        bestBuyQuantity: testCase.input.bestBuyQuantity,
        bestSellQuantity: testCase.input.bestSellQuantity,
        buyVolume: testCase.input.buyVolume,
        sellVolume: testCase.input.sellVolume,
        enableHeuristicProfitPerHour: testCase.input.enableHeuristicProfitPerHour,
        heuristicVolumeWindowHours: testCase.input.heuristicVolumeWindowHours,
      });
      expectMetricsEqual(actual, testCase.expected);
    });
  }

  it('documents the rounding mode the fixture was generated with', () => {
    expect(golden.roundingMode).toBe('decimal.ROUND_HALF_UP, 2 places');
  });
});

describe('the rounding cases that break a naive JS port', () => {
  // These are the cases where `Number.prototype.toFixed` disagrees with Python's
  // Decimal ROUND_HALF_UP. Kept as explicit named assertions so a regression
  // names the cause rather than just "case half-up-2.675 failed".
  it('rounds 2.675 half-up to 2.68 (toFixed gives 2.67)', () => {
    expect(computeMetrics({ buyOrderPrice: 1.0, sellOfferPrice: 3.675 }).spread).toBeCloseTo(
      2.68,
      10,
    );
  });

  it('rounds 1.005 half-up to 1.01 (toFixed gives 1.00)', () => {
    expect(computeMetrics({ buyOrderPrice: 0.5, sellOfferPrice: 1.505 }).spread).toBeCloseTo(
      1.01,
      10,
    );
  });

  it('rounds -2.675 away from zero to -2.68', () => {
    expect(computeMetrics({ buyOrderPrice: 3.675, sellOfferPrice: 1.0 }).spread).toBeCloseTo(
      -2.68,
      10,
    );
  });

  it('charges tax on the gross sell price, not the spread', () => {
    // 120 * 0.01 = 1.2 tax on a spread of 20 -> net 18.8
    const metrics = computeMetrics({ buyOrderPrice: 100.0, sellOfferPrice: 120.0 });
    expect(metrics.taxAmount).toBeCloseTo(1.2, 10);
    expect(metrics.profitPerFlip).toBeCloseTo(18.8, 10);
  });

  it('computes ROI from the unrounded profit', () => {
    const metrics = computeMetrics({ buyOrderPrice: 3.0, sellOfferPrice: 10.0 });
    expect(metrics.profitPerFlip).toBeCloseTo(6.9, 10);
    expect(metrics.roiPercent).toBeCloseTo(230.0, 10);
  });

  it('returns null ROI rather than dividing by a zero buy price', () => {
    const metrics = computeMetrics({ buyOrderPrice: 0.0, sellOfferPrice: 50.0 });
    expect(metrics.spread).toBeCloseTo(50.0, 10);
    expect(metrics.roiPercent).toBeNull();
  });
});

describe('bankersRound matches Python round()', () => {
  it('rounds exact halves to even', () => {
    expect(bankersRound(0.125, 2)).toBeCloseTo(0.12, 12);
    expect(bankersRound(0.135, 2)).toBeCloseTo(0.14, 12);
    expect(bankersRound(2.5, 0)).toBeCloseTo(2, 12);
    expect(bankersRound(3.5, 0)).toBeCloseTo(4, 12);
  });

  it('uses the exact double value, not a x100 product', () => {
    // 2.675 * 100 is 267.49999999999997, which would wrongly round to 2.67.
    expect(bankersRound(2.675, 2)).toBeCloseTo(2.67, 12);
  });

  it('passes non-finite values through', () => {
    expect(Number.isNaN(bankersRound(NaN, 2))).toBe(true);
    expect(bankersRound(Infinity, 2)).toBe(Infinity);
  });
});

describe('isGoodBuySuggestion golden parity', () => {
  interface FilterGolden {
    items: BazaarItemState[];
    filterCases: {
      name: string;
      thresholds: { minProfit: number | null; minVolume: number | null; budgetCap: number | null };
      expectedAccepted: string[];
    }[];
  }
  const golden = loadGolden<FilterGolden>('filter_and_rank');

  for (const testCase of golden.filterCases) {
    it(`accepts the same set for ${testCase.name}`, () => {
      const accepted = golden.items
        .filter((item) =>
          isGoodBuySuggestion(item, {
            minProfit: testCase.thresholds.minProfit,
            minVolume: testCase.thresholds.minVolume,
            budgetCap: testCase.thresholds.budgetCap,
          }),
        )
        .map((item) => item.itemId);
      expect(accepted).toEqual(testCase.expectedAccepted);
    });
  }
});

describe('rankItems golden parity', () => {
  interface RankGolden {
    rankInput: BazaarItemState[];
    rankExpectedOrder: string[];
  }
  const golden = loadGolden<RankGolden>('filter_and_rank');

  it('orders by profit, roi, volume, then id ascending', () => {
    const ordered = rankItems(golden.rankInput).map((item) => item.itemId);
    expect(ordered).toEqual(golden.rankExpectedOrder);
  });

  it('sorts nulls last on every numeric key', () => {
    const ordered = rankItems(golden.rankInput).map((item) => item.itemId);
    // 'D' is the all-null row and must come last.
    expect(ordered[ordered.length - 1]).toBe('D');
  });

  it('is deterministic for equal keys', () => {
    const first = rankItems(golden.rankInput).map((i) => i.itemId);
    const second = rankItems([...golden.rankInput].reverse()).map((i) => i.itemId);
    expect(second).toEqual(first);
  });
});
