/**
 * The scheduled refresh tick (Phase 3 gate) against a real D1.
 *
 * The tick is exercised through `runTick(env, scheduledTimeSeconds)`, which
 * takes its clock as a parameter, so every assertion is deterministic. Upstream
 * is a mocked `globalThis.fetch` — no test reaches the network.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTick } from '../src/refresher';
import { prepareDatabase, testEnv } from './helpers';
import type { Env } from '../src/env';

const NOW = 1_760_000_000;

function refresherEnv(): Env {
  return {
    ...testEnv,
    CRAFTERSMC_API_KEY: 'test-key',
    REFRESHER_ENABLED: 'true',
    UPSTREAM_REQUEST_DELAY_SECONDS: '0',
  } as unknown as Env;
}

async function exec(sql: string, params: unknown[] = []): Promise<void> {
  await testEnv.DB.prepare(sql).bind(...params).run();
}

async function resetToCatalog(itemIds: string[], opts: { warmupDone?: boolean } = {}): Promise<void> {
  await exec('DELETE FROM login_failures');
  await exec('DELETE FROM upstream_log');
  await exec('DELETE FROM item_history');
  await exec('DELETE FROM favorites');
  await exec('DELETE FROM item_state');
  await exec('DELETE FROM catalog');
  await exec('DELETE FROM refresher_meta');

  await exec("INSERT INTO refresher_meta (key, value) VALUES ('enabled', '1')");
  await exec("INSERT INTO refresher_meta (key, value) VALUES ('warmup_done', ?)", [
    opts.warmupDone ? '1' : '0',
  ]);
  // Fresh catalog (no refetch this tick).
  await exec("INSERT INTO refresher_meta (key, value) VALUES ('last_catalog_refresh_at', ?)", [
    String(NOW - 100),
  ]);

  for (const itemId of itemIds) {
    await exec('INSERT INTO catalog (item_id, display_name, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)', [
      itemId,
      itemId.replace(/_/g, ' '),
      NOW,
      NOW,
    ]);
    await exec("INSERT INTO item_state (item_id, status, last_attempt_at, priority) VALUES (?, 'pending', NULL, 0)", [
      itemId,
    ]);
  }
}

function detailsPayload(itemId: string, buyPrice = 100, sellPrice = 120): Record<string, unknown> {
  return {
    success: true,
    itemId,
    buyTopEntries: [{ price: buyPrice, quantity: 10, orderCount: 1 }],
    sellTopEntries: [{ price: sellPrice, quantity: 10, orderCount: 1 }],
    buyVolume: 1000,
    sellVolume: 800,
    weeklyAveragePrice: 110,
  };
}

interface MockOptions {
  rateLimited?: boolean;
  detailsFor?: (itemId: string) => Record<string, unknown>;
}

function installUpstreamMock(itemIds: string[], options: MockOptions = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);

    if (url.includes('/v1/resources/skyblock/bazaar/items')) {
      return new Response(JSON.stringify({ success: true, items: itemIds }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const match = url.match(/\/v1\/skyblock\/bazaar\/(.+)\/details$/);
    if (!match) {
      return new Response('not found', { status: 404 });
    }

    if (options.rateLimited) {
      return new Response('', { status: 429, headers: { 'Retry-After': '30' } });
    }

    const itemId = decodeURIComponent(match[1]!);
    const payload = options.detailsFor ? options.detailsFor(itemId) : detailsPayload(itemId);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeAll(async () => {
  await prepareDatabase();
});

beforeEach(async () => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function countFetched(): Promise<number> {
  const row = await testEnv.DB.prepare(
    'SELECT COUNT(*) AS n FROM item_state WHERE last_attempt_at IS NOT NULL',
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

async function meta(key: string): Promise<string | null> {
  const row = await testEnv.DB.prepare('SELECT value FROM refresher_meta WHERE key = ?')
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

describe('warm-up vs steady quota', () => {
  it('fetches WARMUP_ITEMS_PER_TICK (6) while warming up, then 2 in steady state', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `item_${index}`);
    await resetToCatalog(ids, { warmupDone: false });
    const fetchMock = installUpstreamMock(ids);

    // Warm-up tick: 6 items.
    const first = await runTick(refresherEnv(), NOW);
    expect(first.warmup).toBe(true);
    expect(first.fetched).toBe(6);
    expect(await countFetched()).toBe(6);

    // Second warm-up tick: the 4 still-never-fetched items, plus 2 re-fetches to
    // fill the warm-up quota of 6. Only after every item has been attempted does
    // warm-up end.
    const second = await runTick(refresherEnv(), NOW + 60);
    expect(second.fetched).toBe(6);
    expect(await countFetched()).toBe(10);
    // Now every item has been attempted once; warm-up is recorded done.
    expect(await meta('warmup_done')).toBe('1');

    // Steady tick: only 2 items.
    const third = await runTick(refresherEnv(), NOW + 120);
    expect(third.warmup).toBe(false);
    expect(third.fetched).toBe(2);

    // No upstream call ever exceeded the item quota: 6 + 6 + 2 = 14 detail
    // fetches, and the catalog was already fresh so none of them fetched it.
    expect(fetchMock.mock.calls.length).toBe(14);
  });

  it('fetches new catalog items first (never-attempted sorts first)', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    await resetToCatalog(ids, { warmupDone: true });
    // 'c' was fetched long ago; the rest were fetched recently.
    await exec('UPDATE item_state SET last_attempt_at = ? WHERE item_id = ?', [NOW - 10_000, 'c']);
    await exec('UPDATE item_state SET last_attempt_at = ? WHERE item_id != ?', [NOW - 10, 'c']);

    const fetchMock = installUpstreamMock(ids);
    await runTick(refresherEnv(), NOW);

    // Steady quota = 2, and 'c' is the least-recently-attempted, so it is first.
    const detailCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/details'));
    expect(detailCalls.length).toBe(2);
    expect(String(detailCalls[0]![0])).toContain('/c/details');
  });
});

describe('the rolling guard', () => {
  it('blocks the tick when the 300s window is exhausted', async () => {
    const ids = Array.from({ length: 5 }, (_, index) => `item_${index}`);
    await resetToCatalog(ids, { warmupDone: true });
    // Fill the window to the 38-request ceiling.
    for (let index = 0; index < 38; index += 1) {
      await exec('INSERT INTO upstream_log (ts) VALUES (?)', [NOW - 10]);
    }

    const fetchMock = installUpstreamMock(ids);
    const summary = await runTick(refresherEnv(), NOW);

    expect(summary.reason).toBe('window_exhausted');
    expect(summary.quota).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reduces the quota by whatever the window has already used', async () => {
    const ids = Array.from({ length: 6 }, (_, index) => `item_${index}`);
    await resetToCatalog(ids, { warmupDone: false }); // warm-up quota 6
    for (let index = 0; index < 36; index += 1) {
      await exec('INSERT INTO upstream_log (ts) VALUES (?)', [NOW - 10]);
    }

    const fetchMock = installUpstreamMock(ids);
    const summary = await runTick(refresherEnv(), NOW);

    // 38 - 36 = 2 allowed, even though warm-up would like 6.
    expect(summary.quota).toBe(2);
    const detailCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/details'));
    expect(detailCalls.length).toBe(2);
  });
});

describe('429 backoff', () => {
  it('halts the tick, sets backoff, and leaves the item at the front', async () => {
    const ids = ['a', 'b', 'c', 'd'];
    await resetToCatalog(ids, { warmupDone: true });
    const fetchMock = installUpstreamMock(ids, { rateLimited: true });

    const summary = await runTick(refresherEnv(), NOW);

    expect(summary.rateLimited).toBe(true);
    const backoff = Number(await meta('backoff_until'));
    expect(backoff).toBeGreaterThan(NOW);

    // The rate-limited item keeps last_attempt_at NULL, so it stays first.
    const row = await testEnv.DB.prepare(
      "SELECT last_attempt_at FROM item_state WHERE item_id = 'a'",
    ).first<{ last_attempt_at: number | null }>();
    expect(row?.last_attempt_at).toBeNull();
  });

  it('clears the 429 streak on the next success', async () => {
    const ids = ['a', 'b'];
    await resetToCatalog(ids, { warmupDone: true });
    installUpstreamMock(ids, { rateLimited: true });
    await runTick(refresherEnv(), NOW);
    expect(await meta('consecutive_429s')).toBe('1');

    // Next tick succeeds.
    const fetchMock = installUpstreamMock(ids);
    await exec("UPDATE refresher_meta SET value = '0' WHERE key = 'backoff_until'");
    await runTick(refresherEnv(), NOW + 600);

    expect(await meta('consecutive_429s')).toBe('0');
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
  });
});

describe('the lease', () => {
  it('refuses to run when another tick holds the lease', async () => {
    const ids = ['a', 'b'];
    await resetToCatalog(ids, { warmupDone: true });
    await exec("INSERT INTO refresher_meta (key, value) VALUES ('lease_until', ?)", [String(NOW + 100)]);

    const fetchMock = installUpstreamMock(ids);
    const summary = await runTick(refresherEnv(), NOW);

    expect(summary.reason).toBe('lease_held');
    expect(summary.leaseAcquired).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs when the previous lease has expired', async () => {
    const ids = ['a', 'b'];
    await resetToCatalog(ids, { warmupDone: true });
    await exec("INSERT INTO refresher_meta (key, value) VALUES ('lease_until', ?)", [String(NOW - 10)]);

    const fetchMock = installUpstreamMock(ids);
    const summary = await runTick(refresherEnv(), NOW);

    expect(summary.leaseAcquired).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('the kill switch', () => {
  it('stops upstream calls within one tick when enabled=0', async () => {
    const ids = ['a', 'b'];
    await resetToCatalog(ids, { warmupDone: true });
    await exec("UPDATE refresher_meta SET value = '0' WHERE key = 'enabled'");

    const fetchMock = installUpstreamMock(ids);
    const summary = await runTick(refresherEnv(), NOW);

    expect(summary.reason).toBe('disabled_by_meta');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing when the env kill switch is off', async () => {
    const ids = ['a', 'b'];
    await resetToCatalog(ids, { warmupDone: true });
    const fetchMock = installUpstreamMock(ids);

    const summary = await runTick(
      { ...refresherEnv(), REFRESHER_ENABLED: 'false' } as unknown as Env,
      NOW,
    );

    expect(summary.reason).toBe('disabled_by_env');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('history dedup', () => {
  it('writes no history row when the state is unchanged', async () => {
    const ids = ['a'];
    await resetToCatalog(ids, { warmupDone: true });
    installUpstreamMock(ids, { detailsFor: () => detailsPayload('a', 100, 120) });
    await runTick(refresherEnv(), NOW);

    const first = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM item_history WHERE item_id = 'a'",
    ).first<{ n: number }>();
    expect(first?.n).toBe(1);

    // Same payload again -> unchanged state hash -> no new row.
    await runTick(refresherEnv(), NOW + 60);
    const second = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM item_history WHERE item_id = 'a'",
    ).first<{ n: number }>();
    expect(second?.n).toBe(1);
  });

  it('writes exactly one history row when the state changes', async () => {
    const ids = ['a'];
    await resetToCatalog(ids, { warmupDone: true });
    let price = 100;
    installUpstreamMock(ids, { detailsFor: () => detailsPayload('a', price, 120) });
    await runTick(refresherEnv(), NOW);

    price = 110;
    installUpstreamMock(ids, { detailsFor: () => detailsPayload('a', price, 120) });
    await runTick(refresherEnv(), NOW + 60);

    const row = await testEnv.DB.prepare(
      "SELECT COUNT(*) AS n FROM item_history WHERE item_id = 'a'",
    ).first<{ n: number }>();
    expect(row?.n).toBe(2);
  });
});

describe('favorites priority', () => {
  it('fetches a bumped favorite next without starving the queue', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    await resetToCatalog(ids, { warmupDone: true });
    // Everything fetched recently except none; give 'd' a priority bump.
    await exec('UPDATE item_state SET priority = 1 WHERE item_id = ?', ['d']);
    await exec('UPDATE item_state SET last_attempt_at = ? WHERE item_id != ?', [NOW - 10, 'd']);

    const fetchMock = installUpstreamMock(ids);
    await runTick(refresherEnv(), NOW);

    const detailCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/details'));
    expect(String(detailCalls[0]![0])).toContain('/d/details');

    // The bump is cleared on success, so 'd' does not starve the rest next tick.
    const priority = await testEnv.DB.prepare(
      "SELECT priority FROM item_state WHERE item_id = 'd'",
    ).first<{ priority: number }>();
    expect(priority?.priority).toBe(0);
  });
});
