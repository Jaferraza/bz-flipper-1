/**
 * `/api/*` routes — port of `app/routes.py` plus the auth routes.
 *
 * A hand-rolled router is used rather than Hono: nine paths with one shared gate
 * do not justify a dependency, and the Free plan's 10 ms CPU budget per
 * invocation (which includes cron ticks) is a stated risk, so cold-start and
 * bundle size are worth keeping minimal.
 *
 * `/api/refresh` from the Flask app is deliberately NOT carried over: it is
 * replaced by the D1 `enabled` kill switch, which needs no redeploy (plan §10).
 */

import { staleAfterSeconds, type ApiConfig } from './config';
import { Store } from './store';
import {
  getHistorySeries,
  getItemDetail,
  getMarketData,
  type MarketQuery,
  type ServicesContext,
} from './services';
import {
  SESSION_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  gateStatus,
  handleLogin,
  handleSessionCheck,
  parseCookies,
  readJsonObject,
  requireSession,
  verifySessionToken,
} from './auth';
import { isoUtcFromEpochSeconds } from './numeric';
import type { Env } from './env';
import type { StatusPayload } from './models';

export interface RouteDeps {
  env: Env;
  config: ApiConfig;
  store: Store;
  now: number;
  /** Origins allowed to POST. Derived from the request plus configured extras. */
  allowedOrigins: string[];
}

/**
 * Per-isolate memo of the memoized `/api/market` body.
 *
 * Plan §10 asks for ~10 s of memoization "so bursts do not multiply D1 reads".
 * Caveat, recorded because it is a real limitation: an isolate cache is not
 * shared and is not durable (docs/PARITY.md §2), so this reduces reads within one
 * isolate's traffic only. It is a burst absorber, not a cache layer.
 */
const MARKET_MEMO_TTL_MS = 10_000;
interface MarketMemo {
  etag: string;
  body: string;
  expiresAt: number;
  key: string;
}
let marketMemo: MarketMemo | null = null;

/** Exposed for tests; isolates are not guaranteed to be reused. */
export function clearMarketMemo(): void {
  marketMemo = null;
}

// ---------------------------------------------------------------------------
// Query parsing (mirrors Flask's silent coercion)
// ---------------------------------------------------------------------------

/**
 * Flask's `request.args.get(name, type=float)` returns None for anything that is
 * not a valid number, rather than raising or producing NaN. NaN matters: a NaN
 * would make every threshold comparison false and silently empty the dashboard.
 */
function parseOptionalFloat(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseOptionalInt(raw: string | null): number | null {
  const parsed = parseOptionalFloat(raw);
  if (parsed === null) return null;
  return Math.trunc(parsed);
}

/** `favorites=a,b` — split on comma, trim, drop empties. */
function parseFavoritesCsv(raw: string | null): string[] {
  if (raw === null || raw === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

function parseMarketQuery(url: URL): MarketQuery {
  const params = url.searchParams;
  const favoritesOnlyRaw = (params.get('favorites_only') ?? 'false').toLowerCase();
  return {
    search: params.get('search'),
    sortBy: params.get('sort_by') ?? 'profit',
    sortDir: params.get('sort_dir') ?? 'desc',
    minProfit: parseOptionalFloat(params.get('min_profit')),
    minVolume: parseOptionalInt(params.get('min_volume')),
    budgetCap: parseOptionalFloat(params.get('budget_cap')),
    favorites: parseFavoritesCsv(params.get('favorites')),
    favoritesOnly: favoritesOnlyRaw === 'true' || favoritesOnlyRaw === '1',
    lookbackWindow: params.get('lookback_window') ?? '1h',
  };
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

/**
 * Headers every gated response carries.
 *
 * `Cache-Control: private, max-age=0, must-revalidate` plus `Vary: Cookie`
 * replaces Flask's `public, max-age=600`: the responses are gated now, so a
 * shared cache must never hold one (plan §10). The ETag/304 mechanism itself is
 * unchanged.
 */
function gatedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'private, max-age=0, must-revalidate',
    Vary: 'Cookie',
    'X-Robots-Tag': 'noindex, nofollow',
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: gatedHeaders(headers) });
}

/** Derive the request's own origin so same-origin POSTs are allowed. */
function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

function buildAllowedOrigins(request: Request, config: ApiConfig): string[] {
  const origins = new Set<string>([requestOrigin(request)]);
  // Pages preview deployments (`<hash>.<project>.pages.dev`) POST to the same
  // origin they are served from, which the line above already covers. Any extra
  // origin must be configured explicitly rather than wildcarded.
  for (const origin of config.extraAllowedOrigins) origins.add(origin);
  return [...origins];
}

function evictExpiredMarketMemo(nowMs: number): void {
  if (marketMemo !== null && marketMemo.expiresAt <= nowMs) marketMemo = null;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleMarket(deps: RouteDeps, url: URL, request: Request): Promise<Response> {
  const query = parseMarketQuery(url);
  const cacheKey = url.search; // query string only, matching the Flask ETag input
  const nowMs = deps.now * 1000;
  evictExpiredMarketMemo(nowMs);

  let etag: string;
  let body: string;

  if (marketMemo !== null && marketMemo.key === cacheKey) {
    ({ etag, body } = marketMemo);
  } else {
    const context = await withCatalogFacts(deps);
    const payload = await getMarketData(context, query);
    body = JSON.stringify(payload);
    etag = await computeEtag(body);
    marketMemo = { etag, body, expiresAt: nowMs + MARKET_MEMO_TTL_MS, key: cacheKey };
  }

  const quoted = `"${etag}"`;
  const ifNoneMatch = request.headers.get('If-None-Match');
  if (ifNoneMatch !== null && ifNoneMatch.replace(/"/g, '') === etag) {
    // 304 with the ETag and caching directives, and an empty body — exactly the
    // Flask behaviour, with the header values updated for a gated route.
    return new Response(null, { status: 304, headers: gatedHeaders({ ETag: quoted }) });
  }

  return new Response(body, {
    status: 200,
    headers: gatedHeaders({ ETag: quoted, 'Content-Type': 'application/json; charset=utf-8' }),
  });
}

/** ETag over the serialized body; 16 hex chars, as Flask produced. */
async function computeEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

async function handleItemDetail(deps: RouteDeps, itemId: string): Promise<Response> {
  const context = await withCatalogFacts(deps);
  const detail = await getItemDetail(context, itemId);
  if (detail === null) {
    return jsonResponse({ error: `Item '${itemId}' not found` }, 404);
  }
  return jsonResponse(detail);
}

async function handleHistory(deps: RouteDeps, url: URL, itemId: string): Promise<Response> {
  const context = await withCatalogFacts(deps);
  const window = url.searchParams.get('window') ?? '24h';
  return jsonResponse(await getHistorySeries(context, itemId, window));
}

async function handleCatalog(deps: RouteDeps): Promise<Response> {
  const catalog = await deps.store.catalogWithTimestamps();
  return jsonResponse({ catalog });
}

async function handleGetFavorites(deps: RouteDeps): Promise<Response> {
  return jsonResponse({ favorites: await deps.store.favorites() });
}

async function handlePostFavorites(deps: RouteDeps, request: Request): Promise<Response> {
  const parsed = await readJsonObject(request, 64 * 1024);
  if (!parsed.ok) {
    const status = parsed.reason === 'too_large' ? 413 : 400;
    return jsonResponse({ error: 'invalid_request' }, status);
  }

  const body = parsed.value!;
  const rejections: string[] = [];

  /** Validate one id against the catalog (exact, case-sensitive) and cap. */
  const validate = async (raw: unknown): Promise<string | null> => {
    if (typeof raw !== 'string' || raw === '') {
      rejections.push('invalid_item_id');
      return null;
    }
    if (!(await deps.store.catalogHas(raw))) {
      rejections.push(`unknown_item_id:${raw}`);
      return null;
    }
    return raw;
  };

  if (typeof body.itemId === 'string') {
    const itemId = await validate(body.itemId);
    if (itemId === null) return jsonResponse({ error: 'invalid_request', detail: rejections }, 400);
    const isFavorite = body.isFavorite === undefined ? true : Boolean(body.isFavorite);
    await deps.store.setFavorite(itemId, isFavorite, deps.now);
  } else if (Array.isArray(body.favorites)) {
    const raw = body.favorites.filter((entry): entry is string => typeof entry === 'string');
    if (raw.length > deps.config.maxFavorites) {
      return jsonResponse(
        { error: 'too_many_favorites', max: deps.config.maxFavorites },
        400,
      );
    }
    const validated: string[] = [];
    for (const entry of raw) {
      const itemId = await validate(entry);
      if (itemId !== null && !validated.includes(itemId)) validated.push(itemId);
    }
    if (validated.length !== raw.length) {
      return jsonResponse({ error: 'invalid_request', detail: rejections }, 400);
    }
    await deps.store.setAllFavorites(validated, deps.now);
  } else {
    return jsonResponse({ error: 'invalid_request' }, 400);
  }

  return jsonResponse({ favorites: await deps.store.favorites() });
}

async function handleStatus(deps: RouteDeps, request: Request): Promise<Response> {
  const { store, config, now } = deps;
  const [catalogSize, fetched, counts] = await Promise.all([
    store.countCatalog(),
    store.countFetched(),
    store.statusCounts(),
  ]);

  const [
    warmupDone,
    enabledMeta,
    lastTickAt,
    lastSuccessTickAt,
    backoffUntil,
    authFailed,
    windowUsed,
  ] = await Promise.all([
    store.getMeta('warmup_done'),
    store.getMeta('enabled'),
    store.getMetaNumber('last_tick_at'),
    store.getMetaNumber('last_success_tick_at'),
    store.getMetaNumber('backoff_until'),
    store.getMeta('upstream_auth_failed'),
    store.countUpstreamSince(now - config.upstreamWindowSeconds),
  ]);

  const warmup = warmupDone === null || warmupDone === '0';
  const cycleSeconds = estimatedCycle(catalogSize, config.itemsPerTick);
  const staleAfter = staleAfterSeconds(config, catalogSize);
  const oldestAge = await oldestItemAge(store, now);

  const okCount = counts.ok ?? 0;
  const staleCount = (counts.stale ?? 0) + (counts.error ?? 0) + (counts.not_populated ?? 0);
  const refresherEnabled =
    config.refresherEnabled && (enabledMeta === null ? true : enabledMeta !== '0');

  const payload: StatusPayload = {
    generatedAt: isoUtcFromEpochSeconds(now),
    lastRefreshAt: lastSuccessTickAt === null ? null : isoUtcFromEpochSeconds(lastSuccessTickAt),
    nextRefreshAt: isoUtcFromEpochSeconds(now + cycleSeconds),
    stale: oldestAge !== null && staleAfter > 0 && oldestAge > staleAfter,
    refreshInProgress: false,
    versionHash: (await deps.store.getMeta('version_hash')) ?? 'unknown',
    totalItems: catalogSize,
    activeItems: okCount,
    staleItems: staleCount,
    queueProgress: {
      completed: warmup ? fetched : catalogSize,
      total: catalogSize,
      currentItem: '',
    },
    totalCycles: Number((await store.getMeta('total_cycles')) ?? '0') || 0,
    successfulCycles: Number((await store.getMeta('successful_cycles')) ?? '0') || 0,
    failedCycles: Number((await store.getMeta('failed_cycles')) ?? '0') || 0,
    // --- hosted additions (plan §10) ---
    warmup,
    itemsPerTick: config.itemsPerTick,
    estimatedCycleSeconds: cycleSeconds,
    oldestItemAgeSeconds: oldestAge,
    windowUsed,
    windowMax: config.upstreamWindowMax,
    upstreamAuthFailed: authFailed === '1',
    backoffUntil,
    refresherEnabled,
  };

  // Surface a misconfigured gate instead of letting it look like a wrong
  // password. Only the shape is exposed, never the secret.
  return jsonResponse({ ...payload, gate: gateStatus(config), lastTickAt }, 200, {
    'Cache-Control': 'private, no-store',
  });
}

async function oldestItemAge(store: Store, now: number): Promise<number | null> {
  const oldestSuccess = await store.oldestSuccessAt();
  if (oldestSuccess === null) return null;
  return now - oldestSuccess;
}

async function withCatalogFacts(deps: RouteDeps): Promise<ServicesContext> {
  const catalogSize = await deps.store.countCatalog();
  return {
    store: deps.store,
    now: deps.now,
    snapshotRetentionDays: deps.config.snapshotRetentionDays,
    staleAfterSeconds: staleAfterSeconds(deps.config, catalogSize),
    catalogSize,
    itemsPerTick: deps.config.itemsPerTick,
  };
}

function estimatedCycle(catalogSize: number, itemsPerTick: number): number {
  const perTick = itemsPerTick < 1 ? 1 : itemsPerTick;
  return Math.ceil(catalogSize / perTick) * 60;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function handleRequest(request: Request, env: Env, config: ApiConfig): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  const now = Math.floor(Date.now() / 1000);
  const deps: RouteDeps = {
    env,
    config,
    store: new Store(env.DB),
    now,
    allowedOrigins: [],
  };
  deps.allowedOrigins = buildAllowedOrigins(request, config);

  // Static-asset and unknown paths are not this Worker's problem.
  if (!pathname.startsWith('/api/')) {
    return jsonResponse({ error: 'not_found' }, 404);
  }

  // --- public routes -------------------------------------------------------
  if (pathname === '/api/login') {
    if (request.method !== 'POST') return methodNotAllowed(['POST']);
    const clientIp = request.headers.get('X-BZ-Client-IP') ?? '';
    const result = await handleLogin({
      config,
      store: deps.store,
      request,
      clientIp,
      now,
      allowedOrigins: deps.allowedOrigins,
    });
    const headers: Record<string, string> = {
      // Login responses must never be cached, and a failed login is not worth
      // an ETag.
      'Cache-Control': 'private, no-store',
      ...(result.headers ?? {}),
    };
    if (result.sessionCookie !== undefined) headers['Set-Cookie'] = result.sessionCookie;
    return Response.json(result.body, { status: result.status, headers });
  }

  if (pathname === '/api/logout') {
    if (request.method !== 'POST') return methodNotAllowed(['POST']);
    return Response.json(
      { authenticated: false },
      {
        status: 200,
        headers: {
          'Cache-Control': 'private, no-store',
          'Set-Cookie': clearSessionCookie(),
        },
      },
    );
  }

  if (pathname === '/api/session') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    const result = await handleSessionCheck(config, request, now);
    return Response.json(result.body, {
      status: result.status,
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie' },
    });
  }

  // --- gated routes --------------------------------------------------------
  const gateResponse = await requireSession(config, request, now);
  if (gateResponse !== null) return gateResponse;

  if (pathname === '/api/market') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    return handleMarket(deps, url, request);
  }

  if (pathname === '/api/status') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    return handleStatus(deps, request);
  }

  if (pathname === '/api/items/catalog') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    return handleCatalog(deps);
  }

  if (pathname === '/api/favorites') {
    if (request.method === 'GET' || request.method === 'HEAD') return handleGetFavorites(deps);
    if (request.method === 'POST') return handlePostFavorites(deps, request);
    return methodNotAllowed(['GET', 'POST']);
  }

  if (pathname.startsWith('/api/items/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    const itemId = decodeURIComponent(pathname.slice('/api/items/'.length));
    if (itemId === '') return jsonResponse({ error: 'not_found' }, 404);
    return handleItemDetail(deps, itemId);
  }

  if (pathname.startsWith('/api/history/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed(['GET']);
    const itemId = decodeURIComponent(pathname.slice('/api/history/'.length));
    if (itemId === '') return jsonResponse({ error: 'not_found' }, 404);
    return handleHistory(deps, url, itemId);
  }

  return jsonResponse({ error: 'not_found' }, 404);
}

function methodNotAllowed(allowed: string[]): Response {
  return Response.json(
    { error: 'method_not_allowed' },
    { status: 405, headers: { Allow: allowed.join(', '), 'Cache-Control': 'private, no-store' } },
  );
}

export {
  buildSessionCookie,
  clearSessionCookie,
  parseCookies,
  SESSION_COOKIE_NAME,
  verifySessionToken,
};
