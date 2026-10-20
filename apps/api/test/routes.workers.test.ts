/**
 * Route behaviour against a real D1 (`workers` project) — the Phase 2 gate:
 * every `/api/*` path, payload shape, ETag/304, favorites validation, and the
 * guarantee that no route handler reaches upstream.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { authedRequest, login, seedDatabase, testEnv } from './helpers';
import { clearMarketMemo } from '../src/routes';

beforeAll(async () => {
  await seedDatabase();
});

beforeEach(() => {
  clearMarketMemo();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the gate on real routes', () => {
  it('returns 401 for /api/market without a cookie', async () => {
    const response = await worker.fetch(new Request('https://bz-flip.example/api/market'), testEnv);
    expect(response.status).toBe(401);
    expect((await response.json()) as { error: string }).toEqual({ error: 'unauthorized' });
  });

  it('returns 401 for every gated route without a cookie', async () => {
    const paths = [
      '/api/status',
      '/api/items/catalog',
      '/api/favorites',
      '/api/items/enchanted_diamond',
      '/api/history/enchanted_diamond',
    ];
    for (const path of paths) {
      const response = await worker.fetch(new Request(`https://bz-flip.example${path}`), testEnv);
      expect(response.status, path).toBe(401);
    }
  });

  it('keeps /api/login, /api/logout and /api/session public', async () => {
    const session = await worker.fetch(
      new Request('https://bz-flip.example/api/session'),
      testEnv,
    );
    expect(session.status).toBe(401); // public, but reports "not authenticated"
    expect(((await session.json()) as { authenticated: boolean }).authenticated).toBe(false);

    const logout = await worker.fetch(
      new Request('https://bz-flip.example/api/logout', { method: 'POST' }),
      testEnv,
    );
    expect(logout.status).toBe(200);
  });
});

describe('read routes once authenticated', () => {
  let cookie: string | null;

  beforeAll(async () => {
    ({ cookie } = await login(worker));
    expect(cookie).not.toBeNull();
  });

  it('serves /api/market with the Flask payload shape', async () => {
    const response = await worker.fetch(authedRequest('/api/market', cookie), testEnv);
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    for (const key of [
      'generatedAt',
      'lastRefreshAt',
      'nextRefreshAt',
      'stale',
      'refreshInProgress',
      'versionHash',
      'totalCount',
      'lookbackWindow',
      'items',
    ]) {
      expect(body, `missing ${key}`).toHaveProperty(key);
    }

    const items = body.items as Record<string, unknown>[];
    expect(items.length).toBeGreaterThan(0);
    // An item row carries the wire fields the frontend relies on.
    const first = items[0]!;
    for (const key of [
      'itemId',
      'displayName',
      'buyOrderPrice',
      'sellOfferPrice',
      'profitPerFlip',
      'roiPercent',
      'isFavorite',
      'priceChange',
      'priceChangePercent',
      'volumeChange',
    ]) {
      expect(first, `missing item.${key}`).toHaveProperty(key);
    }
  });

  it('sorts by profit descending by default, nulls last', async () => {
    const response = await worker.fetch(authedRequest('/api/market', cookie), testEnv);
    const items = ((await response.json()) as { items: { profitPerFlip: number | null }[] }).items;
    const profits = items.map((item) => item.profitPerFlip);
    const nonNull = profits.filter((value): value is number => value !== null);
    expect([...nonNull].sort((a, b) => b - a)).toEqual(nonNull);
    // Nulls (missing side) come last.
    expect(profits[profits.length - 1]).toBeNull();
  });

  it('honours the search filter', async () => {
    const response = await worker.fetch(authedRequest('/api/market?search=diamond', cookie), testEnv);
    const body = (await response.json()) as { items: { itemId: string }[] };
    expect(body.items.length).toBeGreaterThan(0);
    for (const item of body.items) {
      expect(item.itemId.toLowerCase()).toContain('diamond');
    }
  });

  it('honours the budget_cap filter', async () => {
    const unconstrained = await worker.fetch(authedRequest('/api/market', cookie), testEnv);
    const unconstrainedBody = (await unconstrained.json()) as { items: { itemId: string }[] };
    const allIds = unconstrainedBody.items.map((i) => i.itemId);
    expect(allIds).toContain('SUPER_COMPACTOR_3000');

    // SUPER_COMPACTOR_3000 requires 1,750,000 budget; capping at 10,000 must exclude it
    const capped = await worker.fetch(authedRequest('/api/market?budget_cap=10000', cookie), testEnv);
    const cappedBody = (await capped.json()) as { items: { itemId: string }[] };
    const cappedIds = cappedBody.items.map((i) => i.itemId);
    expect(cappedIds).not.toContain('SUPER_COMPACTOR_3000');
    expect(cappedIds).toContain('wheat');
  });

  it('returns an ETag and a 304 on a matching If-None-Match', async () => {
    const first = await worker.fetch(authedRequest('/api/market', cookie), testEnv);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    expect(first.status).toBe(200);

    const second = await worker.fetch(
      authedRequest('/api/market', cookie, { headers: { 'If-None-Match': etag! } }),
      testEnv,
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
  });

  it('sends private caching directives and Vary: Cookie', async () => {
    const response = await worker.fetch(authedRequest('/api/market', cookie), testEnv);
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=0, must-revalidate');
    expect(response.headers.get('Vary')).toBe('Cookie');
  });

  it('serves /api/items/catalog sorted by item id', async () => {
    const response = await worker.fetch(authedRequest('/api/items/catalog', cookie), testEnv);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { catalog: { itemId: string }[] };
    const ids = body.catalog.map((entry) => entry.itemId);
    expect(ids).toEqual([...ids].sort());
  });

  it('serves /api/items/{id} detail with history and the disclaimer', async () => {
    const response = await worker.fetch(
      authedRequest('/api/items/enchanted_diamond', cookie),
      testEnv,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toHaveProperty('item');
    expect(body).toHaveProperty('history');
    expect(body).toHaveProperty('disclaimer');
  });

  it('returns 404 for an unknown /api/items/{id}', async () => {
    const response = await worker.fetch(authedRequest('/api/items/does_not_exist', cookie), testEnv);
    expect(response.status).toBe(404);
  });

  it('serves /api/history/{id} with window and points', async () => {
    const response = await worker.fetch(
      authedRequest('/api/history/enchanted_diamond?window=24h', cookie),
      testEnv,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { itemId: string; window: string; points: unknown[] };
    expect(body.itemId).toBe('enchanted_diamond');
    expect(body.window).toBe('24h');
    expect(Array.isArray(body.points)).toBe(true);
  });

  it('serves /api/status with the queueProgress and gate additions', async () => {
    const response = await worker.fetch(authedRequest('/api/status', cookie), testEnv);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    for (const key of [
      'queueProgress',
      'totalItems',
      'warmup',
      'itemsPerTick',
      'estimatedCycleSeconds',
      'oldestItemAgeSeconds',
      'windowUsed',
      'windowMax',
      'upstreamAuthFailed',
      'refresherEnabled',
      'gate',
    ]) {
      expect(body, `missing ${key}`).toHaveProperty(key);
    }
    expect((body.queueProgress as { total: number }).total).toBe((body.totalItems as number));
  });
});

describe('favorites', () => {
  let cookie: string | null;

  beforeAll(async () => {
    ({ cookie } = await login(worker));
  });

  it('lists favorites', async () => {
    const response = await worker.fetch(authedRequest('/api/favorites', cookie), testEnv);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { favorites: string[] };
    expect(Array.isArray(body.favorites)).toBe(true);
  });

  it('adds a favorite with an itemId payload and returns the updated list', async () => {
    // The mock catalog ids are UPPERCASE; `ENCHANTED_IRON` is the real seeded id.
    const response = await worker.fetch(
      authedRequest('/api/favorites', cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'ENCHANTED_IRON', isFavorite: true }),
      }),
      testEnv,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { favorites: string[] };
    expect(body.favorites).toContain('ENCHANTED_IRON');
  });

  it('rejects an item id that differs only in case (exact, case-sensitive)', async () => {
    // `ENCHANTED_IRON` exists in the seed; the lowercase form does not, which
    // proves the catalog membership test is case-sensitive rather than a
    // case-insensitive lookup.
    const response = await worker.fetch(
      authedRequest('/api/favorites', cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'enchanted_iron', isFavorite: true }),
      }),
      testEnv,
    );
    expect(response.status).toBe(400);
  });

  it('rejects a non-JSON content type', async () => {
    const response = await worker.fetch(
      authedRequest('/api/favorites', cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'itemId=enchanted_iron',
      }),
      testEnv,
    );
    expect(response.status).toBe(400);
  });

  it('rejects a favorites list over the cap', async () => {
    const tooMany = Array.from({ length: 200 }, (_, index) => `item_${index}`);
    const response = await worker.fetch(
      authedRequest('/api/favorites', cookie, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorites: tooMany }),
      }),
      testEnv,
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; max: number };
    expect(body.error).toBe('too_many_favorites');
  });
});

describe('no upstream access from any route', () => {
  let cookie: string | null;

  beforeAll(async () => {
    ({ cookie } = await login(worker));
  });

  it('never calls fetch while serving routes', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    spy.mockImplementation(() => {
      throw new Error('a route handler called the network — this must never happen');
    });

    const paths = [
      '/api/market',
      '/api/market?search=diamond',
      '/api/status',
      '/api/items/catalog',
      '/api/favorites',
      '/api/items/enchanted_diamond',
      '/api/history/enchanted_diamond',
    ];
    for (const path of paths) {
      const response = await worker.fetch(authedRequest(path, cookie), testEnv);
      expect(response.status, path).toBeLessThan(500);
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('method allowlist', () => {
  it('rejects a DELETE on a read route', async () => {
    const { cookie } = await login(worker);
    const response = await worker.fetch(
      authedRequest('/api/market', cookie, { method: 'DELETE' }),
      testEnv,
    );
    expect(response.status).toBe(405);
  });
});
