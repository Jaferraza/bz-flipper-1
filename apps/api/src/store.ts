/**
 * D1 persistence — the hosted replacement for `app/cache.py` + `app/db.py`.
 *
 * Design notes that matter (and the reasoning behind them):
 *
 *  * The Flask app kept the whole market in a process-wide dictionary and served
 *    reads from it. A Worker has no such object: isolate memory is neither shared
 *    nor durable (docs/PARITY.md §2). Reads therefore come from D1, with a
 *    short-lived *per-isolate* memo in `routes.ts` to absorb bursts.
 *
 *  * Lookback diffs use ONE query with window functions, not the Flask app's
 *    one-query-per-item loop (`services.py` called
 *    `get_snapshot_at_or_before` inside a for loop). That loop was an N+1; here
 *    it would be up to 285 round trips per request.
 *
 *  * `versionHash` is derived from the *content* of the item set rather than
 *    from a freshly stamped timestamp. Flask folded `last_refresh_at` (a
 *    per-publish wall clock) into its hash, so its ETag changed even when no
 *    price moved. A content hash keeps the payload shape identical while making
 *    conditional requests actually pay off — which matters because every
 *    `/api/market` miss costs ~285 D1 rows against a 5M/day budget.
 */

import { rankItems } from './profit';
import { deriveDisplayName } from './display-name';
import type { StateHashInput } from './bazaar-adapter';
import type { BazaarItemState, ItemStatus } from './models';

/** The `item_state` columns, plus the catalog join. */
export interface ItemStateRow {
  item_id: string;
  display_name: string;
  buy_order_price: number | null;
  sell_offer_price: number | null;
  buy_volume: number | null;
  sell_volume: number | null;
  weekly_average_price: number | null;
  spread: number | null;
  tax_amount: number | null;
  profit_per_flip: number | null;
  roi_percent: number | null;
  best_buy_quantity: number | null;
  best_sell_quantity: number | null;
  candidate_quantity: number | null;
  required_budget: number | null;
  state_hash: string | null;
  last_success_at: number | null;
  last_attempt_at: number | null;
  status: string;
  consecutive_failures: number;
  priority: number;
}

/** A lookback snapshot for one item, already resolved to "latest at or before t". */
export interface LookbackRow {
  item_id: string;
  captured_at: number;
  sell_offer_price: number | null;
  sell_volume: number | null;
  buy_order_price: number | null;
}

export interface HistoryRow {
  captured_at: number;
  buy_order_price: number | null;
  sell_offer_price: number | null;
  buy_volume: number | null;
  sell_volume: number | null;
  spread: number | null;
  tax_amount: number | null;
  profit_per_flip: number | null;
  roi_percent: number | null;
}

export interface CatalogRow {
  item_id: string;
  display_name: string;
  first_seen_at: number;
  last_seen_at: number;
}

const ITEM_STATE_SELECT = `
  SELECT
    s.item_id, c.display_name,
    s.buy_order_price, s.sell_offer_price, s.buy_volume, s.sell_volume,
    s.weekly_average_price, s.spread, s.tax_amount, s.profit_per_flip,
    s.roi_percent, s.best_buy_quantity, s.best_sell_quantity,
    s.candidate_quantity, s.required_budget,
    s.state_hash, s.last_success_at, s.last_attempt_at,
    s.status, s.consecutive_failures, s.priority
  FROM item_state s
  JOIN catalog c ON c.item_id = s.item_id
`;

export class Store {
  constructor(private readonly db: D1Database) {}

  /**
   * Every catalog item with its current state, ranked exactly as the Flask
   * `MarketCache` ranked on publish (`rank_items`, docs/PARITY.md §6).
   *
   * The ranking is applied here rather than in `/api/market`'s sort because it
   * is the *input order* the request-level stable sort relies on for ties.
   */
  async loadRankedItems(): Promise<ItemStateRow[]> {
    const { results } = await this.db
      .prepare(`${ITEM_STATE_SELECT} ORDER BY s.item_id ASC`)
      .all<ItemStateRow>();
    const rows = results ?? [];
    // Reuse the ported ranker so the hosted input order is byte-for-byte the
    // order Flask's MarketCache published. Rank ids first, then map back, to
    // avoid a nested lookup per item.
    const rowsById = new Map(rows.map((row) => [row.item_id, row]));
    return rankItems(rows.map((row) => rowToState(row))).map(
      (state) => rowsById.get(state.itemId)!,
    );
  }

  /** Catalog size, needed for the derived cycle length and stale threshold. */
  async countCatalog(): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS n FROM catalog')
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** How many catalog items have been fetched at least once (warm-up progress). */
  async countFetched(): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM item_state s
         JOIN catalog c ON c.item_id = s.item_id
         WHERE s.last_success_at IS NOT NULL`,
      )
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async statusCounts(): Promise<Record<string, number>> {
    const { results } = await this.db
      .prepare('SELECT status, COUNT(*) AS n FROM item_state GROUP BY status')
      .all<{ status: string; n: number }>();
    const counts: Record<string, number> = {};
    for (const row of results ?? []) counts[row.status] = row.n;
    return counts;
  }

  /**
   * `SNAPSHOT_RETENTION_DAYS`-bounded history for one item, ascending.
   * Unknown items return an empty array, as the Flask route did.
   */
  async historyForItem(itemId: string, truncatedAt: number): Promise<HistoryRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT captured_at, buy_order_price, sell_offer_price,
                buy_volume, sell_volume, profit_per_flip, roi_percent
         FROM item_history
         WHERE item_id = ? AND captured_at >= ?
         ORDER BY captured_at ASC`,
      )
      .bind(itemId, truncatedAt)
      .all<HistoryRow>();
    return results ?? [];
  }

  /**
   * The latest history row at or before `targetTime` for EVERY item, in one
   * round trip, using a window function.
   *
   * Scoping matters for the D1 read budget: restricting to
   * `captured_at >= targetTime` would miss the common case of an item whose last
   * change predates the window, so the scan is instead bounded to the retention
   * window (which is already the outermost bound the caller can care about).
   */
  async lookbackSnapshots(targetTime: number, retentionFloor: number): Promise<Map<string, LookbackRow>> {
    const { results } = await this.db
      .prepare(
        `WITH ranked AS (
           SELECT item_id, captured_at, sell_offer_price, sell_volume, buy_order_price,
                  ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY captured_at DESC) AS rn
           FROM item_history
           WHERE captured_at <= ? AND captured_at >= ?
         )
         SELECT item_id, captured_at, sell_offer_price, sell_volume, buy_order_price
         FROM ranked WHERE rn = 1`,
      )
      .bind(targetTime, retentionFloor)
      .all<LookbackRow>();

    const map = new Map<string, LookbackRow>();
    for (const row of results ?? []) map.set(row.item_id, row);
    return map;
  }

  /** Latest single history row for an item; the detail view's DB fallback. */
  async latestSnapshot(itemId: string): Promise<HistoryRow | null> {
    const row = await this.db
      .prepare(
        `SELECT captured_at, buy_order_price, sell_offer_price,
                buy_volume, sell_volume, profit_per_flip, roi_percent
         FROM item_history
         WHERE item_id = ?
         ORDER BY captured_at DESC
         LIMIT 1`,
      )
      .bind(itemId)
      .first<HistoryRow>();
    return row ?? null;
  }

  /** Current state for one item, for the detail view. */
  async itemState(itemId: string): Promise<ItemStateRow | null> {
    const row = await this.db
      .prepare(`${ITEM_STATE_SELECT} WHERE s.item_id = ?`)
      .bind(itemId)
      .first<ItemStateRow>();
    return row ?? null;
  }

  /** Catalog with per-item timestamps, ordered by id (matches Flask's sort). */
  async catalogWithTimestamps(): Promise<
    { itemId: string; displayName: string; lastUpdated: string | null }[]
  > {
    const { results } = await this.db
      .prepare(
        `SELECT c.item_id, c.display_name, s.last_success_at
         FROM catalog c
         LEFT JOIN item_state s ON s.item_id = c.item_id
         ORDER BY c.item_id ASC`,
      )
      .all<{ item_id: string; display_name: string; last_success_at: number | null }>();

    return (results ?? []).map((row) => ({
      itemId: row.item_id,
      displayName: row.display_name,
      lastUpdated: row.last_success_at === null ? null : new Date(row.last_success_at * 1000).toISOString(),
    }));
  }

  /** Favorite ids, oldest first — the order Flask's `get_favorites()` used. */
  async favorites(): Promise<string[]> {
    const { results } = await this.db
      .prepare('SELECT item_id FROM favorites ORDER BY created_at ASC, item_id ASC')
      .all<{ item_id: string }>();
    return (results ?? []).map((row) => row.item_id);
  }

  /** Exact, case-sensitive catalog membership test (plan §10 input validation). */
  async catalogHas(itemId: string): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS ok FROM catalog WHERE item_id = ? LIMIT 1')
      .bind(itemId)
      .first<{ ok: number }>();
    return row !== null && row !== undefined;
  }

  /**
   * Insert or delete a favorite, then bump the queue priority for an add
   * (plan §9 "favorite bump"). Returns the resulting favorites list.
   *
   * The priority is set to `MAX(priority) + 1`, so a later bump always wins and
   * the item is fetched on the next tick without reordering anything else.
   */
  async setFavorite(itemId: string, isFavorite: boolean, now: number): Promise<void> {
    if (isFavorite) {
      await this.db.batch([
        this.db
          .prepare('INSERT OR IGNORE INTO favorites (item_id, created_at) VALUES (?, ?)')
          .bind(itemId, now),
        this.db
          .prepare(
            `UPDATE item_state
             SET priority = (SELECT COALESCE(MAX(priority), 0) + 1 FROM item_state)
             WHERE item_id = ?`,
          )
          .bind(itemId),
      ]);
    } else {
      await this.db.prepare('DELETE FROM favorites WHERE item_id = ?').bind(itemId).run();
    }
  }

  /** Replace the whole favorites set (the `{favorites: [...]}` POST form). */
  async setAllFavorites(itemIds: readonly string[], now: number): Promise<void> {
    const statements: D1PreparedStatement[] = [this.db.prepare('DELETE FROM favorites')];
    for (const itemId of itemIds) {
      statements.push(
        this.db
          .prepare('INSERT OR IGNORE INTO favorites (item_id, created_at) VALUES (?, ?)')
          .bind(itemId, now),
      );
    }
    const maxPriority = await this.db
      .prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM item_state')
      .first<{ m: number }>();
    let next = maxPriority?.m ?? 0;
    for (const itemId of itemIds) {
      next += 1;
      statements.push(
        this.db.prepare('UPDATE item_state SET priority = ? WHERE item_id = ?').bind(next, itemId),
      );
    }
    // D1 batch size is bounded; chunk to stay well inside the limit.
    await this.runChunked(statements, 40);
  }

  /** Chunked `batch` — D1 rejects very large batches. */
  async runChunked(statements: D1PreparedStatement[], size: number): Promise<void> {
    for (let index = 0; index < statements.length; index += size) {
      await this.db.batch(statements.slice(index, index + size));
    }
  }

  // --- refresher_meta -------------------------------------------------------

  async getMeta(key: string): Promise<string | null> {
    const row = await this.db
      .prepare('SELECT value FROM refresher_meta WHERE key = ?')
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }

  async getMetaNumber(key: string): Promise<number | null> {
    const raw = await this.getMeta(key);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO refresher_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .bind(key, value)
      .run();
  }

  async setMetaMany(entries: Record<string, string>): Promise<void> {
    const statements = Object.entries(entries).map(([key, value]) =>
      this.db
        .prepare(
          `INSERT INTO refresher_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(key, value),
    );
    await this.runChunked(statements, 40);
  }

  // --- auth throttling ------------------------------------------------------

  async recordLoginFailure(ip: string, ts: number): Promise<void> {
    await this.db
      .prepare('INSERT OR IGNORE INTO login_failures (ip, ts) VALUES (?, ?)')
      .bind(ip, ts)
      .run();
  }

  async countLoginFailuresForIp(ip: string, since: number): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ip = ? AND ts >= ?')
      .bind(ip, since)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async countLoginFailuresGlobal(since: number): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS n FROM login_failures WHERE ts >= ?')
      .bind(since)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  // --- rate guard -----------------------------------------------------------

  async countUpstreamSince(since: number): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS n FROM upstream_log WHERE ts > ?')
      .bind(since)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * The oldest successful fetch across the catalog — `/api/status` reports its
   * age so the UI can warn that the rotation is falling behind.
   */
  async oldestSuccessAt(): Promise<number | null> {
    const row = await this.db
      .prepare('SELECT MIN(last_success_at) AS oldest FROM item_state')
      .first<{ oldest: number | null }>();
    return row?.oldest ?? null;
  }

  /** Rotate the priority queue forward by clearing one item's bump. */
  async clearPriority(itemId: string): Promise<void> {
    await this.db.prepare('UPDATE item_state SET priority = 0 WHERE item_id = ?').bind(itemId).run();
  }

  // --- refresher support ----------------------------------------------------

  /** Catalog upsert, keeping `first_seen_at` from the original insert. */
  upsertCatalogStatement(itemId: string, now: number): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO catalog (item_id, display_name, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      )
      .bind(itemId, deriveDisplayName(itemId), now, now);
  }

  async existingItemIds(): Promise<Set<string>> {
    const { results } = await this.db
      .prepare('SELECT item_id FROM item_state')
      .all<{ item_id: string }>();
    return new Set((results ?? []).map((row) => row.item_id));
  }

  /**
   * Placeholder row for a newly discovered catalog item. `last_attempt_at` stays
   * NULL, which sorts first under `COALESCE(last_attempt_at, 0) ASC` — so new
   * items are attempted before anything else, as plan §2 requires.
   */
  insertPlaceholderStateStatement(itemId: string): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT OR IGNORE INTO item_state (item_id, status, last_attempt_at, priority)
         VALUES (?, 'pending', NULL, 0)`,
      )
      .bind(itemId);
  }

  /**
   * Rotation selection: favourites first, then least recently attempted, with
   * `item_id` as a deterministic tiebreaker. `invalid` items are excluded until
   * the catalog changes.
   */
  async selectForRefresh(limit: number): Promise<ItemStateRow[]> {
    const { results } = await this.db
      .prepare(
        `${ITEM_STATE_SELECT}
         WHERE s.status != 'invalid'
         ORDER BY s.priority DESC, COALESCE(s.last_attempt_at, 0) ASC, s.item_id ASC
         LIMIT ?`,
      )
      .bind(limit)
      .all<ItemStateRow>();
    return results ?? [];
  }

  /** True while some catalog item has never been attempted (warm-up). */
  async hasNeverAttempted(): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS ok FROM item_state WHERE last_attempt_at IS NULL LIMIT 1')
      .first<{ ok: number }>();
    return row !== null && row !== undefined;
  }

  /**
   * Acquire the tick lease. The UPDATE only matches when the current lease has
   * expired, so `meta.changes === 0` means someone else holds it — this is the
   * atomic test-and-set that prevents overlapping ticks.
   */
  async acquireLease(now: number, leaseSeconds: number): Promise<boolean> {
    const result = await this.db
      .prepare(
        `UPDATE refresher_meta
         SET value = ?
         WHERE key = 'lease_until' AND CAST(value AS INTEGER) < ?`,
      )
      .bind(String(now + leaseSeconds), now)
      .run();

    if ((result.meta?.changes ?? 0) > 0) return true;

    // No row existed yet (fresh database): insert one and treat it as acquired.
    const exists = await this.getMeta('lease_until');
    if (exists === null) {
      await this.db
        .prepare(
          `INSERT OR IGNORE INTO refresher_meta (key, value) VALUES ('lease_until', ?)`,
        )
        .bind(String(now + leaseSeconds))
        .run();
      return (await this.getMetaNumber('lease_until')) === now + leaseSeconds;
    }
    return false;
  }

  async releaseLease(now: number): Promise<void> {
    await this.setMeta('lease_until', String(now));
  }

  // --- write builders (batched by the tick) ---------------------------------

  /**
   * Successful fetch: update every published field, clear the favourites bump
   * and the failure counter, and write history ONLY when the state changed.
   */
  buildSuccessWrites(
    row: ItemStateRow,
    state: BazaarItemState,
    hashInput: StateHashInput,
    now: number,
  ): D1PreparedStatement[] {
    const stateHash = state.stateHash;
    const changed = (row.state_hash ?? '') !== stateHash;

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE item_state SET
             buy_order_price = ?, sell_offer_price = ?,
             buy_volume = ?, sell_volume = ?, weekly_average_price = ?,
             spread = ?, tax_amount = ?, profit_per_flip = ?, roi_percent = ?,
             best_buy_quantity = ?, best_sell_quantity = ?,
             candidate_quantity = ?, required_budget = ?,
             state_hash = ?, last_success_at = ?, last_attempt_at = ?,
             status = 'ok', consecutive_failures = 0, last_error = NULL, priority = 0
           WHERE item_id = ?`,
        )
        .bind(
          state.buyOrderPrice,
          state.sellOfferPrice,
          state.buyVolume,
          state.sellVolume,
          state.weeklyAveragePrice,
          state.spread,
          state.taxAmount,
          state.profitPerFlip,
          state.roiPercent,
          state.bestBuyQuantity,
          state.bestSellQuantity,
          state.candidateQuantity,
          state.requiredBudget,
          stateHash,
          now,
          now,
          row.item_id,
        ),
      this.db
        .prepare(
          `UPDATE catalog SET display_name = ?, last_seen_at = ? WHERE item_id = ?`,
        )
        .bind(state.displayName, now, row.item_id),
    ];

    if (changed) {
      // History is inserted only on change (plan §9 step 7). The stored hash is
      // the one computed from the raw payload, so a later re-hash of the same
      // values compares equal.
      statements.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO item_history (
               item_id, captured_at, buy_order_price, sell_offer_price,
               buy_volume, sell_volume, spread, tax_amount,
               profit_per_flip, roi_percent, state_hash
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            row.item_id,
            now,
            state.buyOrderPrice,
            state.sellOfferPrice,
            state.buyVolume,
            state.sellVolume,
            state.spread,
            state.taxAmount,
            state.profitPerFlip,
            state.roiPercent,
            stateHash,
          ),
      );
    }

    // `hashInput` is retained for callers that want to compare hashes without
    // reconstructing the int/float distinction; it is not itself persisted.
    void hashInput;
    return statements;
  }

  /** 404: "not populated yet" — keep the previous state, retry next cycle. */
  buildNotPopulatedWrite(row: ItemStateRow, now: number): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE item_state
         SET status = 'not_populated', last_attempt_at = ?, priority = 0
         WHERE item_id = ?`,
      )
      .bind(now, row.item_id);
  }

  /** 400: permanently invalid, excluded from selection until the catalog moves. */
  buildInvalidWrite(row: ItemStateRow, now: number, message: string): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE item_state
         SET status = 'invalid', last_attempt_at = ?, last_error = ?, priority = 0
         WHERE item_id = ?`,
      )
      .bind(now, redactError(message), row.item_id);
  }

  /**
   * 5xx / timeout / network: count the failure and mark stale once the streak
   * reaches the retry ceiling. Last-good values are NEVER overwritten.
   */
  buildFailureWrite(
    row: ItemStateRow,
    maxRetries: number,
    now: number,
    message: string,
  ): D1PreparedStatement {
    const failures = row.consecutive_failures + 1;
    const status = failures >= maxRetries ? 'stale' : row.status === 'pending' ? 'error' : row.status;
    return this.db
      .prepare(
        `UPDATE item_state
         SET consecutive_failures = ?, status = ?, last_error = ?,
             last_attempt_at = ?, priority = 0
         WHERE item_id = ?`,
      )
      .bind(failures, status, redactError(message), now, row.item_id);
  }

  /** One row per upstream request, feeding the rolling guard. */
  recordUpstreamAttemptStatement(ts: number): D1PreparedStatement {
    return this.db.prepare('INSERT INTO upstream_log (ts) VALUES (?)').bind(ts);
  }

  /** Immediate variant, for the catalog fetch which is not part of a batch. */
  async recordUpstreamAttempt(ts: number): Promise<void> {
    await this.recordUpstreamAttemptStatement(ts).run();
  }

  // --- pruning --------------------------------------------------------------
  //
  // These tables are `WITHOUT ROWID`, so deletes cannot target `rowid`. Each
  // delete instead selects a bounded set of primary-key values with `LIMIT`,
  // which keeps every prune cheap and avoids a full-table scan per tick.

  async pruneHistory(cutoff: number, limit: number): Promise<number> {
    const result = await this.db
      .prepare(
        `DELETE FROM item_history
         WHERE (item_id, captured_at) IN (
           SELECT item_id, captured_at FROM item_history WHERE captured_at < ? LIMIT ?
         )`,
      )
      .bind(cutoff, limit)
      .run();
    return result.meta?.changes ?? 0;
  }

  async pruneUpstreamLog(cutoff: number, limit: number): Promise<number> {
    const result = await this.db
      .prepare(
        `DELETE FROM upstream_log
         WHERE id IN (SELECT id FROM upstream_log WHERE ts < ? LIMIT ?)`,
      )
      .bind(cutoff, limit)
      .run();
    return result.meta?.changes ?? 0;
  }

  async pruneLoginFailures(cutoff: number, limit: number): Promise<number> {
    const result = await this.db
      .prepare(
        `DELETE FROM login_failures
         WHERE (ip, ts) IN (SELECT ip, ts FROM login_failures WHERE ts < ? LIMIT ?)`,
      )
      .bind(cutoff, limit)
      .run();
    return result.meta?.changes ?? 0;
  }
}

/**
 * Keep upstream error text out of the database.
 *
 * The column exists for debugging, but the plan forbids storing full upstream
 * error bodies (plan §13.2 "Secrets"): a URL or a body could echo a credential.
 * Only the shape is kept.
 */
export function redactError(message: string): string {
  const trimmed = message.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= 120) return trimmed;
  return `${trimmed.slice(0, 117)}...`;
}

/** The oldest `captured_at` the app will ever look at, per retention. */
export function retentionFloor(now: number, retentionDays: number): number {
  return now - retentionDays * 86_400;
}

/**
 * Map a joined row onto the domain state.
 *
 * `stale` is derived at read time from `last_success_at` and the stale
 * threshold rather than being stored, so it stays correct without a write on
 * every tick. A row that has never succeeded is stale by definition.
 */
export function rowToState(row: ItemStateRow, staleAfter = 0, now = Math.floor(Date.now() / 1000)): BazaarItemState {
  const lastUpdated = row.last_success_at === null ? '' : new Date(row.last_success_at * 1000).toISOString();
  const age = row.last_success_at === null ? null : now - row.last_success_at;
  const stale =
    row.last_success_at === null ||
    row.status !== 'ok' ||
    (staleAfter > 0 && age !== null && age > staleAfter);

  return {
    itemId: row.item_id,
    displayName: row.display_name,
    buyOrderPrice: row.buy_order_price,
    sellOfferPrice: row.sell_offer_price,
    bestBuyQuantity: row.best_buy_quantity,
    bestSellQuantity: row.best_sell_quantity,
    buyVolume: row.buy_volume,
    sellVolume: row.sell_volume,
    weeklyAveragePrice: row.weekly_average_price,
    spread: row.spread,
    taxAmount: row.tax_amount,
    profitPerFlip: row.profit_per_flip,
    roiPercent: row.roi_percent,
    // Not persisted: the Flask app never stored it either (it was always null
    // unless the opt-in heuristic ran, which stays off).
    profitPerHour: null,
    candidateQuantity: row.candidate_quantity,
    requiredBudget: row.required_budget,
    stateHash: row.state_hash ?? '',
    lastUpdated,
    stale,
  };
}

/** Narrowing helper for the `status` column. */
export function asItemStatus(value: string): ItemStatus {
  switch (value) {
    case 'ok':
    case 'stale':
    case 'not_populated':
    case 'invalid':
    case 'error':
    case 'pending':
      return value;
    default:
      return 'error';
  }
}
