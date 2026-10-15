/**
 * Loaders for the Phase 0 golden fixtures.
 *
 * The fixtures in `fixtures/golden/` are generated from the *Flask* code by
 * `scripts/generate_golden_fixtures.py` and verified byte-identical across runs.
 * They are the parity oracle: every assertion in the parity tests compares the
 * TypeScript port against these recorded values, never against values typed by
 * hand.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
/** `apps/api/test` -> repository root. */
export const REPO_ROOT = resolve(here, '..', '..', '..');
export const GOLDEN_DIR = resolve(REPO_ROOT, 'fixtures', 'golden');
export const FIXTURES_DIR = resolve(REPO_ROOT, 'fixtures');
export const DOCS_DIR = resolve(REPO_ROOT, 'docs');

export function loadGolden<T = unknown>(name: string): T {
  const path = resolve(GOLDEN_DIR, name.endsWith('.json') ? name : `${name}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function loadFixture<T = unknown>(name: string): T {
  const path = resolve(FIXTURES_DIR, name.endsWith('.json') ? name : `${name}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function loadDoc<T = unknown>(name: string): T {
  const path = resolve(DOCS_DIR, name.endsWith('.json') ? name : `${name}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

// ---------------------------------------------------------------------------
// Golden file shapes
// ---------------------------------------------------------------------------

export interface DisplayNamesGolden {
  source: string;
  cases: { input: string; output: string }[];
}

export interface OrderBookGolden {
  source: string;
  cases: {
    name: string;
    buyTopEntries: unknown;
    sellTopEntries: unknown;
    expected: {
      bestBuyPrice: number | null;
      bestBuyQuantity: number | null;
      bestSellPrice: number | null;
      bestSellQuantity: number | null;
    };
  }[];
}

export interface ProfitGolden {
  source: string;
  roundingMode: string;
  cases: {
    name: string;
    input: {
      buyOrderPrice: number | null;
      sellOfferPrice: number | null;
      taxRate: number;
      bestBuyQuantity: number | null;
      bestSellQuantity: number | null;
      buyVolume: number | null;
      sellVolume: number | null;
      enableHeuristicProfitPerHour: boolean;
      heuristicVolumeWindowHours: number;
    };
    expected: {
      spread: number | null;
      taxAmount: number | null;
      profitPerFlip: number | null;
      roiPercent: number | null;
      profitPerHour: number | null;
      candidateQuantity: number | null;
      requiredBudget: number | null;
    };
  }[];
}

export interface StateHashGolden {
  source: string;
  note: string;
  cases: {
    input: {
      item_id: string;
      buy: number | null;
      sell: number | null;
      bv: number | null;
      sv: number | null;
    };
    expected: string;
  }[];
}

export interface AdaptGolden {
  source: string;
  fetchedAt: string;
  taxRate: number;
  cases: { input: Record<string, unknown>; expected: Record<string, unknown> }[];
}

export interface CatalogGroundTruth {
  item_count: number;
  unique_item_count: number;
  envelope: string;
  success_field: boolean;
  casing_breakdown: Record<string, number>;
  duplicate_ids: string[];
  sorted_ids: string[];
  first_20_ids: string[];
  wrapper_keys: string[];
  contains_uppercase_example: boolean;
  contains_lowercase_example: boolean;
}
