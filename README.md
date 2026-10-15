
# CraftersMC Bazaar Flip Dashboard

A lightweight, high-performance local dashboard that queries CraftersMC SkyBlock Bazaar data from `https://api.craftersmc.net`, refreshes and caches it every 10 minutes, persists price snapshots in SQLite with change-detection deduplication, and highlights lucrative flipping opportunities.

Built with Python (Flask), SQLite, Vanilla JavaScript, and minimal modern CSS. No frontend build tools, bundlers, or external package managers required.

---

## Key Features

- **10-Minute Snapshot Cache**: Background worker cycle runs every 600 seconds (`CACHE_TTL_SECONDS=600`).
- **Complete Route Isolation**: Frontend/dashboard queries are served 100% from in-memory cache and SQLite. Upstream is never called in response to user requests.
- **Order-Book Arbitrage Metrics**:
  - Highest buy order price (`MAX(buyTopEntries[].price)`)
  - Lowest sell offer price (`MIN(sellTopEntries[].price)`)
  - Configurable 1% tax on sell proceeds (`BAZAAR_TAX_RATE = 0.01`)
  - Net Profit, ROI (%), Gross Spread, and conservative quantity/budget calculation.
- **SQLite History & Deduplication**:
  - Automatically records historical snapshots when price or volume values change.
  - Automatically prunes snapshot history older than 7 days on startup and refresh.
  - Recent change lookback diffs (since last refresh, 1 hour, 24 hours).
- **Interactive Single-Page Interface**:
  - Dark / Light mode (with automatic `prefers-color-scheme` support and manual toggle).
  - Search, sort, min profit, min volume, and budget cap filters.
  - Watchlist / Favorites saved in browser `localStorage`.
  - Item detail inspection modal with 7-day price history chart using vendored Chart.js.
  - Responsive desktop table and mobile stacked cards (<= 640px).
  - Background polling pauses when browser tab is hidden and resumes on focus.

---

## Quickstart

### 1. Requirements
- Python 3.10+ (tested on Python 3.14)

### 2. Setup Virtual Environment & Install Dependencies
```bash
python -m venv .venv
# Windows:
.venv\Scripts\activate
# Linux/macOS:
# source .venv/bin/activate

pip install -r requirements.txt
```

### 3. Configure Environment
```bash
cp .env.example .env
```
*(The API key is optional during development; test fixtures or real API key can be inserted into `.env`).*

### 4. Run the Dashboard
```bash
python run.py
```
Open your browser at:
**[http://127.0.0.1:5000](http://127.0.0.1:5000)**

---

## Configuration Reference

All settings can be customized via `.env`:

| Variable | Default | Description |
|---|---|---|
| `CRAFTERSMC_API_BASE_URL` | `https://api.craftersmc.net` | Authoritative CraftersMC API base URL |
| `CRAFTERSMC_API_KEY` | `""` | Optional API token injected via isolated client |
| `HOST` | `127.0.0.1` | Localhost binding only |
| `PORT` | `5000` | Local web port |
| `CACHE_TTL_SECONDS` | `600` | Refresh cadence (10 minutes) |
| `STATIC_METADATA_TTL_SECONDS` | `43200` | Item IDs list cache TTL (12 hours) |
| `BAZAAR_TAX_RATE` | `0.01` | Bazaar sales tax rate (1%) |
| `UPSTREAM_MAX_CONCURRENCY` | `4` | Concurrency ceiling for per-item details fetch |
| `UPSTREAM_TIMEOUT_SECONDS` | `15` | Upstream request timeout |
| `UPSTREAM_MAX_RETRIES` | `3` | Max retries with backoff and jitter |
| `SNAPSHOT_RETENTION_DAYS` | `7` | SQLite snapshot retention window |
| `USE_MOCK_API` | `false` | Enable to use local schema-faithful JSON fixtures |

---

## Development (Cloudflare app)

The migrated application lives in `apps/`. It needs Node 22+ and pnpm.

```powershell
# DSH bundles the only Node on this machine; put it on PATH first.
. .\scripts\dev-env.ps1      # or: $env:PATH = "<node bin>;$env:PATH"
pnpm install
pnpm test                    # all workspaces
pnpm --filter bz-flip-api test:logic      # pure-logic golden parity only
pnpm --filter bz-flip-api typecheck
```

| Path | Purpose |
|---|---|
| `apps/api/` | the `bz-flip-api` Worker: password gate, `/api/*` reads, scheduled refresher |
| `apps/api/src/profit.ts` | money math, ported from `app/profit.py` |
| `apps/api/src/bazaar-adapter.ts` | upstream→domain mapping, ported from `app/bazaar_adapter.py` |
| `apps/api/src/numeric.ts` | Python/JS numeric-compatibility helpers |
| `apps/api/migrations/0001_init.sql` | D1 schema |
| `apps/api/test/*.logic.test.ts` | golden-parity tests (Node) |
| `apps/api/test/*.workers.test.ts` | tests needing D1 or workerd |

Two test projects are configured on purpose: `logic` runs the ported pure
functions in plain Node, `workers` runs anything needing a real `env` inside
workerd via `@cloudflare/vitest-plugin`.

---

## Migration changelog

This repository is being migrated from the local Flask app to Cloudflare
(Worker backend + Pages frontend) per `CLOUDFLARE_MIGRATION_PLAN.md`. Every
completed phase is logged here. The Flask app described above remains the
running application until the Phase 6 cutover.

### Phase 0 — Baseline (local, no Cloudflare) — complete

| Change | Detail |
|---|---|
| `scripts/secret_scan.py` | Added. Scans every blob reachable from every ref plus the working tree for secret-shaped strings (API-key UUIDs, AWS/GitHub/Cloudflare token shapes, private-key blocks, secret-valued assignments). Prints redacted fingerprints only — never the value. Exit 0 = clean. |
| `.gitignore` | Added `.dev.vars`, `.dev.vars.*` (keeping `.dev.vars.example`), `node_modules/`, `.wrangler/`, `dist/`, `.pytest-tmp/`, `.tmp/`, `pytest-of-*/`, and `.agents/`. |
| `.agents/` | Kept out of git: 40.6 MB / 1 940 vendored files from `cloudflare/skills`, documented in `cloudflare-setup.md` and regenerable by the command there. |
| `cf-tmp/`, `.cf-tmp/` | Removed. These were the empty staging leftovers described in `cloudflare-setup.md`; removal needed a session with unrestricted file access. |
| `docs/PARITY.md` | Added. The §4 audit of current Flask behaviour: every route, JSON shape, metric, rounding mode, and the ⚠ items where a naive port would silently change behaviour. |
| `fixtures/golden/` | Added. 11 golden fixtures generated from the Flask code (adapter, profit, order book, state hash, display names, `/api/market`, catalog, history) for parity testing of the TypeScript port. |
| `docs/API_NOTES.md` | Extended with the live-catalog findings: exact item-ID casing, item count, and the catalog response envelope. |

**Verified**

- `pytest`: **23 passed** (`test_api_favorites_and_catalog` is green; the previously
  failing test now passes unmodified).
- Secret scan: `RESULT: PASS` — 0 findings in git history, 0 in the working tree.
  `.env` holds the live key and is git-ignored (`.gitignore:2`), reported
  separately by the scanner as expected.
- Golden fixtures are reproducible: regenerating twice produced byte-identical
  files for all 11 fixtures (every clock that leaked into a payload — the cache's
  publish stamps, the service lookback boundary, the DB window boundaries and
  `items.updated_at` — is frozen during generation).
- Live catalog recorded: **285 items, all `lower_snake`**, wrapped in
  `{success, items}`. This closes the casing question in `cold_start_summary.md`.
- Baseline tagged `pre-cloudflare`.

**Deviations from the plan text, deliberate**

- The plan named `gitleaks`; no Go toolchain is available here, so
  `scripts/secret_scan.py` implements the equivalent history-plus-worktree scan.
- Two scanner false positives were found and filtered with documented heuristics
  rather than suppressed silently: 40-character all-hex strings (git object ids,
  cited in `cloudflare-setup.md`) and code-attribute reads such as
  `api_key=config.CRAFTERSMC_API_KEY`.

### Phase 1 — Scaffold and pure logic — complete

| Change | Detail |
|---|---|
| `package.json`, `pnpm-workspace.yaml` | Root workspace over `apps/api` and `apps/web`. pnpm reads `pnpm-workspace.yaml`; the npm-style `workspaces` field is kept alongside so either package manager resolves the same packages. |
| `tsconfig.base.json` | Shared strict TypeScript config (`strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`). |
| `apps/api/wrangler.jsonc` | `bz-flip-api`: `workers_dev=false`, `preview_urls=false`, D1 binding `DB`, cron `* * * * *`, `compatibility_date` 2026-10-11, `nodejs_compat`, and a `staging` env (`bz-flip-api-staging`) with `REFRESHER_ENABLED=false`. D1 `database_id` values are placeholders until Phase 5. |
| `apps/api/.dev.vars.example` | Names only, no values. `.dev.vars` is git-ignored. |
| `apps/api/migrations/0001_init.sql` | D1 schema: `catalog`, `item_state`, `item_history`, `favorites`, `upstream_log`, `login_failures`, `refresher_meta`, with the rotation and history indexes. Column names for existing Flask concepts are carried over (per `docs/PARITY.md` §8). |
| `apps/api/src/models.ts` | Domain and payload types mirroring `app/models.py`. |
| `apps/api/src/numeric.ts` | Python-compatibility helpers: `pythonFloatRepr`, `dumpsLikePython`, `isoUtc`, and the `int()`/`float()` coercions. |
| `apps/api/src/profit.ts` | Port of `app/profit.py`: `computeMetrics`, `isGoodBuySuggestion`, `rankItems`, `roundDecimal`, plus `bankersRound` for the lookback diff's separate rounding rule. |
| `apps/api/src/bazaar-adapter.ts` | Port of `app/bazaar_adapter.py`: `deriveDisplayName`, `extractBestOrderBook`, `computeStateHash`, `adaptBazaarItem`. |
| `apps/api/src/config.ts` | Typed config with plan §7 defaults, env overrides, bounds clamping, `gateIsConfigured`, and the derived `estimatedCycleSeconds` / `staleAfterSeconds`. |
| `apps/api/src/env.ts` | Hand-written `Env` binding type (placeholder D1 ids block `wrangler types` until Phase 5). |
| `apps/api/vitest.config.ts` | Two projects: `logic` (Node) and `workers` (workerd, via `@cloudflare/vitest-plugin`). |
| `apps/api/test/*.logic.test.ts` | 127 golden-parity tests. |

**Verified**

- `pnpm -r test`: **127 passed** — `profit` (49), `bazaar-adapter` (64),
  `config` (14) — plus the `apps/web` placeholder.
- `tsc --noEmit` clean for both `tsconfig.json` (src) and `tsconfig.test.json`
  (tests).
- `wrangler deploy --dry-run` parses `wrangler.jsonc` and fails only on the
  not-yet-written entry point, which is Phase 2 work.
- The TypeScript output equals the Flask golden output for every fixture,
  including the four cases the Phase 1 gate names: missing order-book side,
  zero buy price, multi-entry order book (best bid is not index 0), and the
  budget-cap quantity.

**Three real parity bugs found and fixed by the golden tests**

These would each have silently corrupted stored data. All three were caught by
comparing against the recorded Flask output, not by inspection:

1. **`lastUpdated` timestamp format.** `Date.toISOString()` emits
   `2026-10-11T12:00:00.000Z`; Python's `isoformat()` emits
   `2026-10-11T12:00:00+00:00`. Added `isoUtc` in `numeric.ts`.
2. **Float-vs-int in the state hash.** Python's `json.dumps` writes a *float*
   `2000.0` but an *int* `2000`. JavaScript has one `number` type where those are
   the same value, so the distinction cannot be recovered from the value — the
   hash input now applies it per field (prices are floats, volumes are ints),
   mirroring the Flask adapter's coercions. Without this every
   `stateHash` diverged and history deduplication would have written a row on
   every tick.
3. **Empty-string booleans.** Flask's
   `os.getenv(name, "false").lower() in ("true", "1", "yes")` treats a
   *present but empty* variable as `false`; the first port treated it as
   "fall back to default". Fixed in `readBool`.

**Deliberate deviations from the plan text**

- `apps/api/src/config.ts` holds the §7 knobs as typed defaults with env
  overrides rather than as `wrangler.jsonc` `vars`. Wrangler does not inherit
  top-level vars into a named environment, so vars set only at the top level
  would silently be missing under `--env staging`. Secrets still come only from
  the environment, and the operability requirement is unchanged: `ITEMS_PER_TICK`
  and friends can still be overridden by `vars`.
- `@cloudflare/vitest-pool-workers` was renamed upstream to
  `@cloudflare/vitest-plugin`; the maintained package is used, with the current
  `cloudflareTest` plugin API.
- The plan allows Hono or a hand-rolled router. A hand-rolled router is used:
  nine routes with one shared gate do not justify a dependency, and it keeps the
  bundle and cold-start CPU smaller (Free-plan CPU is a stated risk, plan §5).

**Known limitation carried into Phase 2**

- `versionHash` is shape-compatible, not value-identical: Flask computed it over
  an in-process dictionary, and the hosted design has no such object. It will be
  derived deterministically from D1 state (`docs/PARITY.md` §10).

### Phase 2 — D1 data layer, auth, and read routes — complete

| Change | Detail |
|---|---|
| `apps/api/src/store.ts` | D1 persistence: market/catalog/status/favorites/history/lookback queries, plus the auth-throttle and rate-guard queries. `versionHash` is now a content hash of the item set, so conditional requests actually return 304 (Flask folded a wall clock into it and changed on every publish). |
| `apps/api/src/auth.ts` | Password gate: HMAC-SHA256 session (`bz_session=<exp>.<sig>`), key derived from `SESSION_SECRET` **and** `SITE_PASSWORD`, constant-time compare, per-IP + global lockouts, CSRF `Origin` check, JSON/1 KB body limits, and a D1-free 401 path. |
| `apps/api/src/routes.ts` | Hand-rolled router for all `/api/*` paths (login/logout/session public; everything else gated), Flask query parsing, ETag/304 with `private, max-age=0, must-revalidate` + `Vary: Cookie`, and the ~10 s per-isolate market memo. |
| `apps/api/src/services.ts` | `getMarketData` / `getItemDetail` / `getHistorySeries` over D1, with the `(has_value, value)` tuple sort and the two-rounding-rules contract preserved. |
| `apps/api/src/index.ts` | Worker entry: `fetch` → gate + router, `scheduled` → tick, with a generic-500 error boundary. |
| `apps/api/src/api-client.ts` | Upstream client: the two endpoints, `X-API-Key`, `AbortSignal.timeout`, and the status→error taxonomy. **No retries** — a full cycle is ~2 h 20 min, so a failed fetch is retried next cycle (plan §9). |
| `apps/api/seed/development.sql` + `scripts/generate_d1_seed.py` | Deterministic local seed generated by the Flask adapter (11 items: the 7 legacy mock ids + 3 live lowercase ids + a never-fetched row), so tests assert against Python-produced values. |
| `apps/api/test/auth.workers.test.ts`, `routes.workers.test.ts` | 44 Worker tests over a real D1. |

**Verified**

- `pnpm -r test`: **199 passed** (142 logic + 57 workers) across 7 files; `tsc`
  clean for both projects; `wrangler deploy --dry-run` bundles at 94 KiB / 24 KiB
  gzip.
- Every gated route returns `401` without a cookie and the 401 path is proven
  D1-free (a proxied binding that throws on access is never touched).
- Login/lockout behaviour matches §13.1: generic `401`, per-IP and global `429`
  with `Retry-After`, expired/tampered/rotated cookies rejected, missing or
  short `SESSION_SECRET` fails closed, foreign `Origin` rejected.
- No route handler reaches upstream: a spy on `globalThis.fetch` asserts zero
  calls across every read path.
- The request-level sort is golden-tested against `fixtures/golden/market.json`,
  including "nulls first on asc / last on desc" and the unknown-field fallback.

### Phase 3 — Scheduled refresher — complete

| Change | Detail |
|---|---|
| `apps/api/src/refresher.ts` | The tick: kill switches, D1 lease (test-and-set), rolling guard, warm-up → steady quota, least-recently-attempted selection, sequential fetch with buffered batch writes, the plan §9 error table, warm-up boundary detection, and the daily prune. |
| `apps/api/src/store.ts` (refresh methods) | Lease acquire/release, rotation selection, `buildSuccessWrites` (history-on-change only), `buildNotPopulatedWrite`, `buildInvalidWrite`, `buildFailureWrite`, and bounded prunes. |
| `apps/api/test/refresher.workers.test.ts` | 13 tests driving `runTick` against a mocked upstream with a fixed clock. |

**Verified** (each a Phase 3 gate item)

- Warm-up fetches 6 per tick and steady state 2; new (never-attempted) catalog
  items sort first; the transition is detected on the tick that completes warm-up.
- The rolling guard reduces the quota by window usage and blocks the tick
  entirely at the 38-per-300 s ceiling.
- `429` halts the whole tick, sets `backoff_until`, and leaves the item's
  `last_attempt_at` untouched so it stays at the front; the streak clears on the
  next success.
- The lease prevents overlap and expires naturally; the `enabled` kill switch
  stops calls within one tick.
- A favorite bump is fetched next and its `priority` is cleared on success, so it
  does not starve the rest.
- History is written only when `state_hash` changes (1 row for unchanged, 1 more
  for a change).

**Deviations and deferred measurements**

- `upstream_log` uses an autoincrement `id` rather than `ts INTEGER PRIMARY KEY`:
  a tick can issue several requests within one second, and a `ts`-only key would
  collapse them into one row and undercount the rolling guard. The intent
  ("one row per request") is unchanged.
- **CPU per tick (p50/p99) and projected daily D1 reads/writes are deferred to
  Phase 5**, where live traffic exists to measure against. The tick is small by
  design (2–6 items, no heavy crypto) and the read budget was the design target
  (`/api/market` ≈ 285 rows, memoized; the tick scans ≈ 285 to select), but the
  plan's numbers are "verify at deploy time".

---

## Testing

Run the full pytest suite:
```bash
pytest -v
```

The test suite includes 22 unit and integration tests covering:
- Best bid/ask order book price selection
- Tax, spread, net profit, ROI, and budget calculations
- Null guards and divide-by-zero prevention
- State hash generation and snapshot deduplication
- 7-day snapshot retention pruning
- 429 rate limit backoff and dynamic concurrency reduction
- Cache ETag generation and HTTP 304 conditional responses
- Assertion of zero upstream calls during route handling



