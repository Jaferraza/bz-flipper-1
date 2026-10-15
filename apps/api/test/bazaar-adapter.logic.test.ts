/**
 * Golden parity: `bazaar-adapter.ts` and `numeric.ts` vs the recorded Flask
 * output, plus the live-catalog invariants recorded in Phase 0.
 */

import { describe, expect, it } from 'vitest';
import {
  adaptBazaarItem,
  computeStateHash,
  deriveDisplayName,
  extractBestOrderBook,
} from '../src/bazaar-adapter';
import { dumpsLikePython, pythonFloatRepr } from '../src/numeric';
import type { BazaarItemReply } from '../src/models';
import { loadDoc, loadGolden } from './fixtures';
import type {
  AdaptGolden,
  CatalogGroundTruth,
  DisplayNamesGolden,
  OrderBookGolden,
  StateHashGolden,
} from './fixtures';

describe('deriveDisplayName golden parity', () => {
  const golden = loadGolden<DisplayNamesGolden>('display_names');

  for (const testCase of golden.cases) {
    it(`maps ${JSON.stringify(testCase.input)} -> ${JSON.stringify(testCase.output)}`, () => {
      expect(deriveDisplayName(testCase.input)).toBe(testCase.output);
    });
  }

  it('uses capitalize() per word, not title()', () => {
    // Python capitalizes the first letter of each underscore-separated word and
    // lower-cases the rest. `str.title()` would instead upper-case after every
    // non-letter, which differs for hyphens.
    expect(deriveDisplayName('enchanted_raw_duck')).toBe('Enchanted Raw Duck');
    // str.title() would give 'With-Hyphen'; the underscore-only split does not.
    expect(deriveDisplayName('with-hyphen')).toBe('With-hyphen');
    expect(deriveDisplayName('mixed_CaSe_item')).toBe('Mixed Case Item');
    expect(deriveDisplayName('already Spaced Name')).toBe('Already Spaced Name');
    expect(deriveDisplayName('double__underscore')).toBe('Double Underscore');
    expect(deriveDisplayName('123_numeric_first')).toBe('123 Numeric First');
  });
});

describe('extractBestOrderBook golden parity', () => {
  const golden = loadGolden<OrderBookGolden>('order_book');

  for (const testCase of golden.cases) {
    it(`matches Flask for ${testCase.name}`, () => {
      const actual = extractBestOrderBook(testCase.buyTopEntries, testCase.sellTopEntries);
      expect(actual.bestBuyPrice).toBe(testCase.expected.bestBuyPrice);
      expect(actual.bestBuyQuantity).toBe(testCase.expected.bestBuyQuantity);
      expect(actual.bestSellPrice).toBe(testCase.expected.bestSellPrice);
      expect(actual.bestSellQuantity).toBe(testCase.expected.bestSellQuantity);
    });
  }

  it('does not trust index 0', () => {
    const orderBook = extractBestOrderBook(
      [{ price: 1200.0 }, { price: 1250.0 }],
      [{ price: 1500.0 }, { price: 1450.0 }],
    );
    expect(orderBook.bestBuyPrice).toBe(1250.0);
    expect(orderBook.bestSellPrice).toBe(1450.0);
  });

  it('returns all nulls for empty sides', () => {
    expect(extractBestOrderBook([], [])).toEqual({
      bestBuyPrice: null,
      bestBuyQuantity: null,
      bestSellPrice: null,
      bestSellQuantity: null,
    });
  });
});

describe('computeStateHash golden parity', () => {
  const golden = loadGolden<StateHashGolden>('state_hash');

  for (const [index, testCase] of golden.cases.entries()) {
    it(`matches Flask for case ${index} (${JSON.stringify(testCase.input.item_id)})`, async () => {
      const actual = await computeStateHash({
        itemId: testCase.input.item_id,
        buyOrderPrice: testCase.input.buy,
        sellOfferPrice: testCase.input.sell,
        buyVolume: testCase.input.bv,
        sellVolume: testCase.input.sv,
      });
      expect(actual).toBe(testCase.expected);
    });
  }

  it('serializes with Python json.dumps separators', () => {
    // The hash is only reproducible if the canonical JSON matches Python's
    // default separators (", " and ": ") and its sorted keys.
    const payload = dumpsLikePython(
      {
        buy_order_price: 1255.3,
        buy_volume: 51924,
        item_id: 'enchanted_diamond',
        sell_offer_price: 1314.6,
        sell_volume: 24978,
      },
      true,
    );
    expect(payload).toBe(
      '{"buy_order_price": 1255.3, "buy_volume": 51924, "item_id": "enchanted_diamond", ' +
        '"sell_offer_price": 1314.6, "sell_volume": 24978}',
    );
  });

  it('is case-sensitive in the item id', () => {
    const lower = computeStateHash({
      itemId: 'enchanted_diamond',
      buyOrderPrice: 1,
      sellOfferPrice: 2,
      buyVolume: 1,
      sellVolume: 1,
    });
    const upper = computeStateHash({
      itemId: 'ENCHANTED_DIAMOND',
      buyOrderPrice: 1,
      sellOfferPrice: 2,
      buyVolume: 1,
      sellVolume: 1,
    });
    return Promise.all([lower, upper]).then(([a, b]) => expect(a).not.toBe(b));
  });
});

describe('pythonFloatRepr / dumpsLikePython', () => {
  it('keeps the decimal point on whole floats like Python repr', () => {
    expect(pythonFloatRepr(1)).toBe('1.0');
    expect(pythonFloatRepr(1.5)).toBe('1.5');
    expect(String(1)).toBe('1');
  });

  it('writes non-finite floats as Python does, not as JSON.stringify does', () => {
    expect(pythonFloatRepr(NaN)).toBe('NaN');
    expect(pythonFloatRepr(Infinity)).toBe('Infinity');
    expect(pythonFloatRepr(-Infinity)).toBe('-Infinity');
    // The divergence being guarded against:
    expect(JSON.stringify({ v: NaN })).toBe('{"v":null}');
    expect(dumpsLikePython({ v: NaN }, true)).toBe('{"v": NaN}');
  });

  it('preserves short-widest float digits', () => {
    expect(pythonFloatRepr(1255.2999999999952)).toBe(String(1255.2999999999952));
    expect(pythonFloatRepr(1293.2338676122909)).toBe('1293.2338676122909');
  });
});

describe('adaptBazaarItem golden parity', () => {
  for (const goldenName of ['adapt_mock', 'adapt_edge', 'adapt_live'] as const) {
    describe(goldenName, () => {
      const golden = loadGolden<AdaptGolden>(goldenName);
      const fetchTime = new Date(golden.fetchedAt);

      for (const [index, testCase] of golden.cases.entries()) {
        const label =
          typeof testCase.expected.itemId === 'string' && testCase.expected.itemId !== ''
            ? testCase.expected.itemId
            : `case ${index}`;
        it(`matches Flask for ${label}`, async () => {
          const actual = await adaptBazaarItem(testCase.input as BazaarItemReply, {
            taxRate: golden.taxRate,
            fetchTime,
          });
          expect(actual).toEqual(testCase.expected);
        });
      }
    });
  }

  it('rejects nothing and never throws on hostile input', async () => {
    const hostile = {
      success: true,
      itemId: { nested: 'object' },
      buyTopEntries: 'not-an-array',
      sellTopEntries: [null, 42, { price: 'abc' }, { price: 5, quantity: {} }],
      buyVolume: 'not-a-number',
      sellVolume: -1.7,
      weeklyAveragePrice: [],
    } as unknown as BazaarItemReply;

    const actual = await adaptBazaarItem(hostile, { fetchTime: new Date(0) });
    expect(actual.itemId).toBe('[object Object]');
    expect(actual.buyOrderPrice).toBeNull();
    expect(actual.buyVolume).toBeNull();
    expect(actual.sellVolume).toBe(-1);
    expect(actual.weeklyAveragePrice).toBeNull();
  });
});

describe('live catalog invariants (Phase 0 ground truth)', () => {
  const truth = loadDoc<CatalogGroundTruth>('catalog_ground_truth');

  it('records 285 items', () => {
    expect(truth.item_count).toBe(285);
    expect(truth.unique_item_count).toBe(285);
  });

  it('returns every id as lower_snake', () => {
    expect(Object.keys(truth.casing_breakdown)).toEqual(['lower_snake']);
    expect(truth.casing_breakdown.lower_snake).toBe(285);
  });

  it('has no duplicate ids', () => {
    expect(truth.duplicate_ids).toEqual([]);
  });

  it('contains no uppercase ids', () => {
    expect(truth.contains_uppercase_example).toBe(false);
    expect(truth.sorted_ids.every((id) => id === id.toLowerCase())).toBe(true);
  });

  it('wraps the catalog in a success envelope', () => {
    expect(truth.envelope).toBe('object');
    expect(truth.success_field).toBe(true);
    expect(truth.wrapper_keys.sort()).toEqual(['items', 'success']);
  });

  it('derives a non-empty display name for every real id', () => {
    for (const id of truth.sorted_ids) {
      expect(deriveDisplayName(id).length).toBeGreaterThan(0);
    }
  });
});
