/**
 * The scheduled refresh tick — the hosted replacement for `app/refresher.py`.
 *
 * This is the ONLY code that calls CraftersMC (acceptance criterion 1).
 *
 * Model change from the Flask app, deliberate (plan §2): there are no "passes"
 * and no pass counter. Each tick fetches the `ITEMS_PER_TICK` items that have
 * gone longest without an attempt. The "queue" is the ORDER BY clause, not a
 * data structure, so favourites are bumped through `item_state.priority` and a
 * new catalog item (never attempted) naturally sorts first.
 *
 * The lease exists because cron timing is approximate and a tick can run long:
 * without it two overlapping ticks would double the upstream rate.
 */

import { estimatedCycleSeconds, staleAfterSeconds, type ApiConfig } from './config';
import { CraftersMcClient, UpstreamError } from './api-client';
import { adaptBazaarItemDetailed } from './bazaar-adapter';
import { Store, type ItemStateRow } from './store';
import { loadConfig } from './config';
import type { Env } from './env';

/** How long a tick holds the lease. Longer than any expected tick. */
const LEASE_SECONDS = 90;

/** When upstream auth has failed, probe at most this often. */
const AUTH_PROBE_INTERVAL_SECONDS = 600;

/** Exponential backoff after 429s: 5 min doubling to a 1 h cap, plus jitter. */
const BACKOFF_BASE_SECONDS = 300;
const BACKOFF_MAX_SECONDS = 3600;

/** Prune at most once per day, and bound each delete so it stays cheap. */
const PRUNE_INTERVAL_SECONDS = 86_400;
const PRUNE_BATCH_LIMIT = 500;

const UPSTREAM_LOG_RETENTION_SECONDS = 3600;
const LOGIN_FAILURE_RETENTION_SECONDS = 86_400;

export interface TickSummary {
  ran: boolean;
  reason?: string;
  leaseAcquired?: boolean;
  catalogRefreshed?: boolean;
  catalogSize?: number;
  quota?: number;
  fetched?: number;
  ok?: number;
  failed?: number;
  notPopulated?: number;
  invalid?: number;
  rateLimited?: boolean;
  backoffUntil?: number | null;
  authFailed?: boolean;
  warmup?: boolean;
  pruned?: boolean;
  durationMs?: number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Sleep between upstream requests inside one tick. */
function sleep(seconds: number): Promise<void> {
  if (seconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/** Jitter of up to 10 %, so two recovered environments do not resume in lockstep. */
function withJitter(seconds: number): number {
  return Math.round(seconds * (1 + Math.random() * 0.1));
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * Refresh the catalog when it is missing or older than
 * `STATIC_METADATA_TTL_SECONDS`, then insert placeholder `item_state` rows for
 * ids that are new. Returns true when a fetch happened (it consumes one slot of
 * the tick's upstream quota).
 */
async function refreshCatalogIfStale(
  store: Store,
  client: CraftersMcClient,
  config: ApiConfig,
  now: number,
): Promise<{ refreshed: boolean; size: number }> {
  const lastRefresh = await store.getMetaNumber('last_catalog_refresh_at');
  const size = await store.countCatalog();
  const isStale =
    lastRefresh === null || now - lastRefresh > config.staticMetadataTtlSeconds || size === 0;

  if (!isStale) return { refreshed: false, size };

  const itemIds = await client.getBazaarItems();
  if (itemIds.length === 0) {
    throw new UpstreamError('Catalog returned no items', 'invalid_response');
  }

  // Ids are stored verbatim (plan §3.9): no casing normalisation anywhere.
  const seen = new Set<string>();
  const catalogStatements: D1PreparedStatement[] = [];
  for (const itemId of itemIds) {
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    catalogStatements.push(
      store.upsertCatalogStatement(itemId, now),
    );
  }

  const existing = await store.existingItemIds();
  const newIds = [...seen].filter((itemId) => !existing.has(itemId));
  const stateStatements = newIds.map((itemId) => store.insertPlaceholderStateStatement(itemId));

  await store.runChunked([...catalogStatements, ...stateStatements], 40);

  return { refreshed: true, size: seen.size };
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

/**
 * The items to fetch this tick: favourite bumps first, then the least recently
 * attempted, with `item_id` as a deterministic tiebreaker.
 *
 * Favourites are NOT sorted ahead of everything else — a favourite fetched a
 * minute ago would win every tick and starve the catalog (plan §9 step 6). The
 * `priority` bump only applies at the moment it is added.
 */
async function selectItems(store: Store, quota: number): Promise<ItemStateRow[]> {
  return store.selectForRefresh(quota);
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export async function runTick(env: Env, scheduledTimeSeconds: number): Promise<TickSummary> {
  const startedAt = Date.now();
  const config = loadConfig(env);
  const store = new Store(env.DB);
  const now = Math.floor(scheduledTimeSeconds);
  const summary: TickSummary = { ran: false, warmup: false, pruned: false };

  // 1. Kill switches and backoff.
  if (!config.refresherEnabled) return { ...summary, reason: 'disabled_by_env' };

  const enabledMeta = await store.getMeta('enabled');
  if (enabledMeta !== null && enabledMeta === '0') {
    return { ...summary, reason: 'disabled_by_meta' };
  }

  const backoffUntil = await store.getMetaNumber('backoff_until');
  if (backoffUntil !== null && backoffUntil > now) {
    return { ...summary, reason: 'backoff', backoffUntil };
  }

  // 2. Lease. Only the winner may touch `last_attempt_at` (plan §3.6).
  const leaseAcquired = await store.acquireLease(now, LEASE_SECONDS);
  summary.leaseAcquired = leaseAcquired;
  if (!leaseAcquired) return { ...summary, reason: 'lease_held' };

  try {
    // Without a credential there is nothing to call; do not spin. The lease is
    // released before returning.
    if (config.apiKey === '') {
      await store.releaseLease(now);
      return { ...summary, reason: 'no_credential' };
    }

    const client = new CraftersMcClient({
      baseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      apiKeyHeader: config.apiKeyHeader,
      timeoutSeconds: config.upstreamTimeoutSeconds,
    });

    // 3. Upstream-auth failure mode: allow at most one probe per 10 minutes.
    const authFailed = (await store.getMeta('upstream_auth_failed')) === '1';
    if (authFailed) {
      const lastProbe = (await store.getMetaNumber('last_auth_probe_at')) ?? 0;
      if (now - lastProbe < AUTH_PROBE_INTERVAL_SECONDS) {
        await store.releaseLease(now);
        return { ...summary, reason: 'auth_probe_throttled', authFailed: true };
      }
      await store.setMeta('last_auth_probe_at', String(now));
    }

    // 4. Catalog.
    let catalogRefreshed = false;
    let catalogSize = 0;
    try {
      const catalog = await refreshCatalogIfStale(store, client, config, now);
      catalogRefreshed = catalog.refreshed;
      catalogSize = catalog.size;
      if (catalogRefreshed) {
        await Promise.all([
          store.setMeta('last_catalog_refresh_at', String(now)),
          store.recordUpstreamAttempt(now),
        ]);
      }
    } catch (error) {
      if (error instanceof UpstreamError && error.kind === 'rate_limited') {
        await recordRateLimit(store, now, error);
        return { ...summary, rateLimited: true, backoffUntil: await store.getMetaNumber('backoff_until') };
      }
      if (error instanceof UpstreamError && error.kind === 'auth') {
        await store.setMeta('upstream_auth_failed', '1');
        await store.releaseLease(now);
        return { ...summary, reason: 'catalog_auth_failed', authFailed: true };
      }
      throw error;
    }
    summary.catalogRefreshed = catalogRefreshed;
    summary.catalogSize = catalogSize;

    // 5. Quota: warm-up until every catalog item has been fetched once.
    const warmupDoneMeta = await store.getMeta('warmup_done');
    const warmup = warmupDoneMeta === null || warmupDoneMeta === '0';
    summary.warmup = warmup;

    const baseQuota = warmup ? config.warmupItemsPerTick : config.itemsPerTick;
    const used = await store.countUpstreamSince(now - config.upstreamWindowSeconds);
    const allowance = Math.min(baseQuota, Math.max(0, config.upstreamWindowMax - used));
    summary.quota = allowance;
    if (allowance <= 0) {
      await store.releaseLease(now);
      return { ...summary, reason: 'window_exhausted' };
    }

    // 6. Select.
    const selected = await selectItems(store, allowance);
    if (selected.length === 0) {
      // Nothing left to fetch at all (empty catalog). Not the warm-up boundary;
      // a separate "no never-attempted item" check below decides that.
      await store.releaseLease(now);
      await store.setMeta('last_tick_at', String(now));
      return { ...summary, reason: 'nothing_to_fetch' };
    }

    // 7. Fetch sequentially, buffering writes into one batch.
    const counters = { ok: 0, failed: 0, notPopulated: 0, invalid: 0 };
    const writes: D1PreparedStatement[] = [];
    let rateLimited = false;

    for (const [index, row] of selected.entries()) {
      if (index > 0) await sleep(config.upstreamRequestDelaySeconds);

      try {
        const payload = await client.getBazaarItemDetails(row.item_id);
        const adapted = await adaptBazaarItemDetailed(payload, {
          taxRate: config.bazaarTaxRate,
          enableHeuristicProfitPerHour: config.enableHeuristicProfitPerHour,
          heuristicVolumeWindowHours: config.heuristicVolumeWindowHours,
          fetchTime: new Date(now * 1000),
        });
        writes.push(...store.buildSuccessWrites(row, adapted.state, adapted.hashInput, now));
        counters.ok += 1;
      } catch (error) {
        if (!(error instanceof UpstreamError)) throw error;

        if (error.kind === 'rate_limited') {
          // STOP the whole tick. `last_attempt_at` is deliberately NOT updated,
          // so this item stays at the front of the queue.
          rateLimited = true;
          break;
        }
        if (error.kind === 'auth') {
          await store.setMeta('upstream_auth_failed', '1');
          summary.authFailed = true;
          break;
        }
        if (error.kind === 'not_populated') {
          // "Not populated yet": keep the previous state, retry next cycle.
          writes.push(store.buildNotPopulatedWrite(row, now));
          counters.notPopulated += 1;
          continue;
        }
        if (error.kind === 'invalid_id') {
          // Permanently invalid: excluded from selection until the catalog moves.
          writes.push(store.buildInvalidWrite(row, now, error.message));
          counters.invalid += 1;
          continue;
        }

        // 5xx, timeout, network, malformed response.
        writes.push(store.buildFailureWrite(row, config.upstreamMaxRetries, now, error.message));
        counters.failed += 1;
      }
    }

    // Every attempted item logs an upstream request for the rolling guard.
    const attempts = counters.ok + counters.notPopulated + counters.invalid + counters.failed +
      (rateLimited ? 1 : 0);
    for (let index = 0; index < attempts; index += 1) {
      writes.push(store.recordUpstreamAttemptStatement(now));
    }

    summary.fetched = attempts;
    summary.ok = counters.ok;
    summary.failed = counters.failed;
    summary.notPopulated = counters.notPopulated;
    summary.invalid = counters.invalid;

    // Persist everything in one batch (chunked), as plan §9 step 7 requires.
    await store.runChunked(writes, 40);

    // Warm-up boundary: once this tick's writes land and no catalog item is
    // left without an attempt, the next tick switches to the steady quota.
    if (warmup && !(await store.hasNeverAttempted())) {
      await store.setMeta('warmup_done', '1');
      summary.warmup = false;
    }

    if (rateLimited) {
      await recordRateLimit(store, now, null);
      summary.rateLimited = true;
      summary.backoffUntil = await store.getMetaNumber('backoff_until');
    } else if (counters.ok > 0) {
      // A success clears the 429 streak and the auth-failure flag.
      await store.setMetaMany({
        consecutive_429s: '0',
        upstream_auth_failed: '0',
        last_success_tick_at: String(now),
      });
    }

    // 8. Release the lease and record the tick.
    await store.releaseLease(now);
    await store.setMeta('last_tick_at', String(now));

    // 9. Daily prune.
    summary.pruned = await pruneIfDue(store, config, now);

    summary.ran = true;
    summary.durationMs = Date.now() - startedAt;
    return summary;
  } finally {
    // A tick that threw must not hold the lease for its full 90 s.
    try {
      const held = await store.getMetaNumber('lease_until');
      if (held !== null && held > now) await store.releaseLease(now);
    } catch {
      // Best effort; the lease expires on its own.
    }
  }
}

/** Record a 429 and compute the next backoff window. */
async function recordRateLimit(
  store: Store,
  now: number,
  error: UpstreamError | null,
): Promise<void> {
  const previous = (await store.getMetaNumber('consecutive_429s')) ?? 0;
  const streak = previous + 1;

  // Prefer the upstream's own hint; otherwise exponential from 5 min to 1 h.
  const hinted = error?.retryAfter ?? null;
  const base = hinted !== null && hinted > 0
    ? Math.min(hinted, BACKOFF_MAX_SECONDS)
    : Math.min(BACKOFF_BASE_SECONDS * 2 ** (streak - 1), BACKOFF_MAX_SECONDS);

  await store.setMetaMany({
    consecutive_429s: String(streak),
    backoff_until: String(now + withJitter(base)),
  });
}

/**
 * Delete expired rows at most once a day, in bounded batches.
 *
 * Deletes count as written rows in D1, so this is deliberately capped and
 * rate-limited rather than being a full sweep on every tick.
 */
async function pruneIfDue(store: Store, config: ApiConfig, now: number): Promise<boolean> {
  const lastPrune = await store.getMetaNumber('last_prune_at');
  if (lastPrune !== null && now - lastPrune < PRUNE_INTERVAL_SECONDS) return false;

  await store.pruneHistory(now - config.snapshotRetentionDays * 86_400, PRUNE_BATCH_LIMIT);
  await store.pruneUpstreamLog(now - UPSTREAM_LOG_RETENTION_SECONDS, PRUNE_BATCH_LIMIT);
  await store.pruneLoginFailures(now - LOGIN_FAILURE_RETENTION_SECONDS, PRUNE_BATCH_LIMIT);
  await store.setMeta('last_prune_at', String(now));
  return true;
}

/** Reported by `/api/status`; keeps the derived-cycle arithmetic in one place. */
export function cycleSecondsFor(catalogSize: number, config: ApiConfig): number {
  return estimatedCycleSeconds(catalogSize, config.itemsPerTick);
}

/** Reported by `/api/status`; derived stale threshold. */
export function staleThresholdFor(catalogSize: number, config: ApiConfig): number {
  return staleAfterSeconds(config, catalogSize);
}
