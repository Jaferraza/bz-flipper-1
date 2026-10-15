-- BZ Flip initial D1 schema.
--
-- Column names for concepts that already existed in the Flask/SQLite app are
-- carried over deliberately (docs/PARITY.md §8) so the port is a rename, not a
-- reinterpretation: `catalog` replaces `items`, `item_history` replaces
-- `price_snapshots`, `favorites` keeps its shape.
--
-- Timestamps are INTEGER unix epoch seconds (UTC). The old app mixed INTEGER
-- epochs (`price_snapshots.captured_at`) with ISO TEXT (`items.created_at`,
-- `favorites.created_at`); the hosted schema uses epoch seconds throughout and
-- converts to ISO 8601 only when a payload needs it.

-- Live-API-only catalog of Bazaar item ids, never a static list.
-- Item ids are stored VERBATIM as upstream returns them (lowercase snake_case)
-- and are compared case-sensitively: `=` on TEXT in SQLite is byte-wise.
CREATE TABLE IF NOT EXISTS catalog (
  item_id       TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

-- One row per catalog item: the current published state, replacing the old
-- in-memory MarketCache. `last_attempt_at` is what drives the rotation order.
CREATE TABLE IF NOT EXISTS item_state (
  item_id             TEXT PRIMARY KEY,
  buy_order_price     REAL,
  sell_offer_price    REAL,
  buy_volume          INTEGER,
  sell_volume         INTEGER,
  weekly_average_price REAL,
  spread              REAL,
  tax_amount          REAL,
  profit_per_flip     REAL,
  roi_percent         REAL,
  -- Deliberately stored because the catalog lists these two and they are in the
  -- /api/market payload, even though neither is part of state_hash.
  best_buy_quantity   INTEGER,
  best_sell_quantity  INTEGER,
  state_hash          TEXT,
  last_success_at     INTEGER,
  last_attempt_at     INTEGER,
  -- ok | stale | not_populated | invalid | error | pending
  status              TEXT NOT NULL DEFAULT 'pending',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  -- >0 = bumped by a favorite; higher wins; cleared to 0 on success.
  priority            INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (item_id) REFERENCES catalog(item_id)
);

-- Rotation selection sorts by status, so it is indexed. Partial index keeps it
-- small: only rows eligible for selection are in it.
CREATE INDEX IF NOT EXISTS idx_item_state_rotation
  ON item_state (priority DESC, last_attempt_at ASC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_item_state_status
  ON item_state (status);

-- Insert-only history, written ONLY when state_hash changes (docs/PARITY.md §8).
CREATE TABLE IF NOT EXISTS item_history (
  item_id          TEXT NOT NULL,
  captured_at      INTEGER NOT NULL,
  buy_order_price  REAL,
  sell_offer_price REAL,
  buy_volume       INTEGER,
  sell_volume      INTEGER,
  spread           REAL,
  tax_amount       REAL,
  profit_per_flip  REAL,
  roi_percent      REAL,
  state_hash       TEXT NOT NULL,
  PRIMARY KEY (item_id, captured_at)
) WITHOUT ROWID;

-- Feeds the 7-day history window and the prune sweep.
CREATE INDEX IF NOT EXISTS idx_item_history_captured_at
  ON item_history (captured_at);

CREATE TABLE IF NOT EXISTS favorites (
  item_id    TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES catalog(item_id)
);

-- One row per upstream request; the rolling rate guard counts rows in the
-- trailing window. An autoincrement id (rather than `ts INTEGER PRIMARY KEY`)
-- is required because a single tick can issue several requests within one
-- second, and a `ts`-only primary key would collapse them into one row.
CREATE TABLE IF NOT EXISTS upstream_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_upstream_log_ts ON upstream_log (ts);

-- Login throttling. Row per failure, keyed by client IP and timestamp.
CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (ip, ts)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_login_failures_ts
  ON login_failures (ts);

-- Small key/value store for refresher control state. Keys in use:
--   enabled, warmup_done, lease_until, backoff_until, consecutive_429s,
--   upstream_auth_failed, last_catalog_refresh_at, last_prune_at, last_tick_at,
--   last_success_tick_at, version_hash
CREATE TABLE IF NOT EXISTS refresher_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Seed the kill switch so the first tick has something to read. `enabled=1`
-- mirrors REFRESHER_ENABLED=true in wrangler.jsonc; either one can stop ticks
-- without a redeploy.
INSERT OR IGNORE INTO refresher_meta (key, value) VALUES ('enabled', '1');
