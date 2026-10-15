Task: Migrate BZ Flip from a local Flask app to Cloudflare (Worker backend + Pages frontend)

> **Revision 3 (2026-10-11).** Changes since Revision 2: (a) refreshing is now a **continuous rotation of 2 items per minute** through the whole catalog instead of timed 4-hour passes; (b) the site is **public behind a shared-password gate** enforced by the Worker, replacing Cloudflare Access; (c) **no custom domain**, so the site lives on `*.pages.dev`; (d) local history is **not** imported; (e) §13 is now a concrete security checklist.
>
> **How to use this file.** It is a prompt for a coding agent working in the `bz flip` repository. Read the three handoff files first (`session_summary.md`, `cold_start_summary.md`, `Implementation Plan (initial).md`), then the current source, then execute the phases in §14 in order. Each phase ends with a gate. Stop at every **USER ACTION** marker and ask the user to do that step; do not try to log in to Cloudflare, create resources, or handle the API key or the site password yourself.
>
> Platform facts in §5 were checked against Cloudflare's docs on 2026-10-11. Limits and pricing change; re-check §5 before Phase 5 and treat every number there as "verify at deploy time".

---

## 1. Goal

Host BZ Flip online, completely independent of the user's PC, on Cloudflare:

- **Backend = one Cloudflare Worker** (`bz-flip-api`) that owns the scheduled refresher, the upstream CraftersMC calls, the database, the password gate, and all `/api/*` logic.
- **Frontend = one Cloudflare Pages project** (`bz-flip-web`) serving the existing vanilla-JS dashboard as static files.
- **Connection = Pages Functions in the frontend project.** A single catch-all Function under `/api/*` forwards requests to the Worker through a **service binding**. The browser only ever talks to the Pages origin. The Worker has no public URL.

Why two projects: Pages has no scheduled execution, and the refresher needs a cron trigger. The Worker holds everything stateful, scheduled, and secret; Pages holds static files plus a thin proxy.

```
Browser ──► Pages (bz-flip-web)   https://<project>.pages.dev
              ├─ static files: index.html, app.js, styles.css, vendor/chart.js   (free, unlimited)
              └─ Function  functions/api/[[path]].ts                              (thin proxy only)
                     │  service binding BACKEND (no public URL, no CORS)
                     ▼
            Worker (bz-flip-api)  ── fetch()     : password gate, /api/* read paths, POST /api/favorites
                     │             ── scheduled() : cron every minute -> refresh tick
                     ├──► D1 (DB)  current state, history, favorites, catalog, request log, login failures
                     └──► api.craftersmc.net   (called ONLY from the scheduled tick)
```

## 2. Refresh model

**Continuous rotation, least recently updated first.** One Cron Trigger fires every minute. Each tick fetches the `ITEMS_PER_TICK` items that have gone longest without an attempt. The "queue" is not a data structure; it is this query, so there are no passes, no pass counters, and no idle gaps. New catalog items (never attempted) naturally sort first; favorites bumped by the user jump ahead of everything.

| Mode | When | Items per tick | Upstream rate | Result for 280 items |
|---|---|---|---|---|
| **Warm-up** (the "initial refresh") | until every catalog item has been fetched at least once | `WARMUP_ITEMS_PER_TICK = 6` | 30 / 5 min | ~47 min to fill the dashboard |
| **Steady rotation** | afterwards, forever | `ITEMS_PER_TICK = 2` | 10 / 5 min | full cycle ≈ **2 h 20 min** (280 ÷ 2 = 140 min) |
| **Favorite bump** | user favorites an item | takes priority at the next tick | same | fetched within ~1 min |

Expected upstream volume: 2 × 1,440 ≈ **2,880 requests/day**, at 25% of the observed ~40 per 5 minute limit in steady state.

**Arithmetic note (confirm with the user, Q-A):** the request was "2 items per minute … a cycle of 280 items every 4.5 hours". Those two numbers disagree: 2 items/min gives a 2 h 20 min cycle; a ~4.5 h cycle needs about **1 item/min** (280 min ≈ 4 h 40 min). The default is the literal rate, 2 per minute, because it keeps data fresher and costs nothing that matters (still far under every cap). Setting `ITEMS_PER_TICK=1` gives the ~4.5 h cycle. Nothing else in the design changes. User replied: go with 2 items per min with a continous cycle.

The catalog size is never hard-coded (280 or 285); cycle length is always derived: `ceil(N / ITEMS_PER_TICK) × 60 s`. The UI shows the derived value (§12).

## 3. Hard constraints

Carried over:

1. The browser and the Pages Function **never** call CraftersMC. Every dashboard request is answered from D1 (plus short-lived in-isolate memoization). No route handler calls upstream.
2. Auth header is `X-API-Key` (not `Authorization: Bearer`). Config: `CRAFTERSMC_API_KEY_HEADER=X-API-Key`.
3. **Never fan out concurrently.** Upstream concurrency is fixed at 1; remove any setting that allows more.
4. Favorites are persisted server-side and bumped to the front of the refresh queue.

Replaced or new:

5. **Rate:** steady state 2 items per minute (10 upstream requests per 5 minutes), warm-up ≤ 30 per 5 minutes, plus a hard rolling guard of `UPSTREAM_WINDOW_MAX=38` requests in any 300 s counted from the D1 `upstream_log` table. The observed limit is ~40 per 5 minutes (39 succeeded in the stress test).
6. Queue state lives **only in D1**. Only the scheduled tick (holding the D1 lease) updates `last_attempt_at`; `POST /api/favorites` may do exactly one thing to the queue: raise an item's `priority`.
7. **Secrets** (`CRAFTERSMC_API_KEY`, `SITE_PASSWORD`, `SESSION_SECRET`) exist only as Worker secrets (and in the git-ignored `apps/api/.dev.vars` for local runs). Never in `[vars]`, Pages settings, source code, frontend JS, the repo, debug logs or other logs.
8. **Only one environment may have the refresher enabled per API key.** The local Flask refresher, staging, and production share one upstream budget. Staging and local default to `REFRESHER_ENABLED=false`.
9. Store and send item IDs **exactly as the catalog returns them**; never change their case. URL-encode them in upstream paths.
10. The frontend stays buildless vanilla JS (no framework, bundler, or transpiler). The Worker is TypeScript bundled by Wrangler's built-in esbuild, the only build step in the repo.
11. **Every `/api/*` route except `/api/login`, `/api/logout`, and `/api/session` requires a valid session cookie, checked in the Worker, and the gate fails closed** (if `SITE_PASSWORD` or `SESSION_SECRET` is missing, nobody can log in).
12. Rate limit login attempts to 5 per hour.

## 4. What changes, what is preserved, and stack choices

Before writing code, audit the current Flask app and record exact behavior in `docs/PARITY.md`. This is a **port with parity**, except for the refresh model (§2) and the new gate (§13). Items marked ⚠ are where a naive port silently changes behavior.

| Flask today | Cloudflare target | Notes |
|---|---|---|
| `app/api_client.py` (`requests`, `X-API-Key`) | `apps/api/src/api-client.ts` (`fetch`, `AbortSignal.timeout`) | Same two endpoints only: `GET /v1/resources/skyblock/bazaar/items` and `GET /v1/skyblock/bazaar/{itemId}/details` (note the asymmetric prefix). Accept both a bare array and `{success, items}` for the catalog; validate `success` on details. |
| `app/bazaar_adapter.py` | `bazaar-adapter.ts` | Port 1:1, including `derive_display_name()`. Max `buyTopEntries.price`, min `sellTopEntries.price`; never trust index 0. |
| `app/profit.py` (Python `Decimal`) | `profit.ts` | ⚠ Match the existing quantization and rounding mode exactly (read the Python source; do not assume). Prove with golden tests (§15). |
| `app/refresher.py` (thread, `_queue_lock`, `time.sleep`) | `refresher.ts` (`scheduled()` tick, D1 ordering) | ⚠ Threads and sleep do not exist in Workers. Preserve the favorites-bump and 429 semantics (§9); the 7.5 s loop is intentionally dropped. |
| `app/cache.py` (in-memory) | D1 `item_state` + per-isolate memo | ⚠ Isolate memory is neither shared nor durable. |
| `app/db.py` (sqlite3) | `db.ts` (D1, async) | Copy column names from the existing schema; do not invent new ones for existing concepts. |
| `app/services.py` | `services.ts` | Filter/sort/rank over cached rows; deterministic ordering preserved. |
| `app/routes.py` (Flask Blueprint) | `routes.ts` + `auth.ts` | Same paths, JSON shapes, ETag/304 behavior; plus the auth routes and gate. |
| `templates/index.html` (Jinja) | `apps/web/public/index.html` (static) | ⚠ Remove every Jinja expression (`url_for`, injected values); anything server-rendered must come from `/api/status`. |
| `static/app.js`, `styles.css` | `apps/web/public/` | Polling, copy, and login-overlay changes (§12). |
| `.env` / `DB_PATH` | Wrangler vars + secrets + D1 binding | `.dev.vars` for local. |

Also audit and preserve: how favorites are ordered or bumped in the current code, what "stale" and `lastUpdated` mean today (the old 600 s `CACHE_TTL_SECONDS` no longer fits, see §7 `STALE_AFTER_SECONDS`), and whether `X/285` is hard-coded in the UI (it must come from the catalog size).

**Stack choices (language and packages are open to change; these are the picks):**

| Area | Choice | Why |
|---|---|---|
| Backend language | **TypeScript** on Workers | Threads, `requests`, `sqlite3`, and `time.sleep` must all be replaced anyway. Python Workers reached GA in Sept 2026 and can run Flask with D1 bindings, but they run through Pyodide and their behavior under the Free plan's 10 ms CPU cap is unverified; TypeScript is the lower-risk path. |
| Routing | **Hono** (optional; a small hand-rolled router is acceptable) | Tiny, Workers-native, typed bindings. |
| Money math | **`big.js`** (or scaled integers if the audit shows fixed precision) | Lighter and cheaper in CPU than `decimal.js`; configure the rounding mode to match Python's. |
| Sessions | Web Crypto HMAC-SHA-256, no library | Signed cookie, verified per request; no JWT library needed. |
| Upstream validation | Hand-written type guards (no `zod`) | Two small response shapes; keeps the bundle and CPU small. |
| Tests | **vitest** + `@cloudflare/vitest-pool-workers` | First-class D1/Worker emulation. |
| Frontend | Unchanged vanilla JS; **Chart.js vendored** under `public/vendor/` | Vendoring removes a third-party script origin (§13). |

## 5. Platform facts and budgets (Workers Free plan; verified 2026-10-11)

| Fact | Value |
|---|---|
| Workers CPU time per invocation, **including Cron Triggers** | 10 ms (time waiting on I/O does not count) |
| Subrequests per invocation | 50 (a tick uses well under 20 even in warm-up) |
| Cron Triggers per account / minimum interval | 5 / 1 minute |
| Cron wall-clock cap | 15 min |
| Requests (Workers **and** Pages Functions share it) | 100,000 / day, counted per account; static asset requests are free and unlimited |
| D1 | 5M rows read / day, 100k rows written / day, resets 00:00 UTC; indexes add written rows; deletes count as writes |
| Pages Functions | Billed as Workers requests; can bind a Worker via service binding without exposing it |

**Expected daily usage (estimates; Phase 3 measures them with D1 `meta.rows_read/rows_written` and the Workers dashboard):**

| Resource | Estimate | Comment |
|---|---|---|
| Upstream requests | ~2,880 (+ ~2 catalog fetches) | 2 per minute |
| Cron invocations | 1,440 | one per minute |
| D1 rows written | ~10k | per fetched item: state upsert + log row + history row only on change (≤ 3 × 2,880), plus one meta write per tick |
| D1 rows read | ~0.5M | the tick scans ~280 `item_state` rows to pick the stalest; `/api/market` memoized ~10 s |
| Workers + Pages Functions requests | 1,440 cron + ≈2 per `/api/*` call + login attempts | assume a Function call and the bound Worker both count until measured |

Two Free-plan risks to watch: **CPU per tick** (unmeasured; a tick handles only 2 items, 6 in warm-up, plus no heavy crypto) and **request-quota exhaustion on a public site** (§13): cron ticks share the 100k/day pool with visitors and attackers, so if the pool is exhausted refreshing stops until 00:00 UTC. Workers Paid ($5/month) removes both concerns.

## 6. Repository layout

Keep the Flask app in `legacy/` until cutover is verified, then transfer it to a different origin (create one named "old" if none exist by that name).

```
bz-flip/
  .gitignore                    # add .dev.vars, .wrangler/, node_modules/
  README.md                     # rewritten: local dev, deploy, runbook
  package.json                  # npm workspaces: apps/api, apps/web (wrangler, vitest, hono, big.js)
  apps/
    api/                        # Worker -> "bz-flip-api"
      wrangler.jsonc
      .dev.vars.example         # CRAFTERSMC_API_KEY=  SITE_PASSWORD=  SESSION_SECRET=   (no real values)
      migrations/0001_init.sql
      src/
        index.ts                # export default { fetch, scheduled }
        auth.ts                 # login, session cookie, lockout, gate middleware
        routes.ts  services.ts  db.ts  config.ts  models.ts
        api-client.ts  bazaar-adapter.ts  profit.ts
        refresher.ts            # the tick: lease, selection, error handling
      test/                     # vitest + @cloudflare/vitest-pool-workers
    web/                        # Pages -> "bz-flip-web"
      wrangler.jsonc
      public/
        index.html  app.js  styles.css
        vendor/chart.umd.min.js # vendored, version pinned in a comment
        _routes.json            # {"version":1,"include":["/api/*"],"exclude":[]}
        _headers                # security headers (§13)
      functions/api/[[path]].ts # the proxy
  fixtures/                     # existing mock fixtures + golden/ (generated from Flask in Phase 0)
  scripts/export_sqlite_to_d1.py
  docs/                         # PARITY.md, API_NOTES.md, this plan
  legacy/                       # old Flask app until cutover
```

## 7. Cloudflare configuration

`apps/api/wrangler.jsonc` (illustrative; set `compatibility_date` to the date of implementation):

```jsonc
{
  "name": "bz-flip-api",
  "main": "src/index.ts",
  "compatibility_date": "2026-10-11",
  "workers_dev": false,
  "preview_urls": false,
  "observability": { "enabled": true },
  "d1_databases": [
    { "binding": "DB", "database_name": "bz-flip", "database_id": "<filled after create>", "migrations_dir": "migrations" }
  ],
  "triggers": { "crons": ["* * * * *"] },          // one tick per minute (UTC)
  "vars": {
    "CRAFTERSMC_API_BASE_URL": "https://api.craftersmc.net",
    "CRAFTERSMC_API_KEY_HEADER": "X-API-Key",
    "ITEMS_PER_TICK": "2",                         // steady rotation; 1 gives the ~4.5 h cycle
    "WARMUP_ITEMS_PER_TICK": "6",                  // until every catalog item has been fetched once
    "UPSTREAM_WINDOW_MAX": "38",                   // hard rolling guard, per UPSTREAM_WINDOW_SECONDS
    "UPSTREAM_WINDOW_SECONDS": "300",
    "UPSTREAM_REQUEST_DELAY_SECONDS": "2",         // gap between requests inside one tick
    "UPSTREAM_TIMEOUT_SECONDS": "15",
    "UPSTREAM_MAX_RETRIES": "3",                   // consecutive failures before an item is marked stale/error
    "STATIC_METADATA_TTL_SECONDS": "43200",
    "STALE_AFTER_SECONDS": "0",                    // 0 = derived: 2 x cycle length
    "BAZAAR_TAX_RATE": "0.01",
    "SNAPSHOT_RETENTION_DAYS": "7",
    "MAX_FAVORITES": "100",
    "SESSION_TTL_SECONDS": "2592000",              // 30 days
    "LOGIN_MAX_FAILURES_PER_IP": "5",
    "LOGIN_LOCK_SECONDS": "900",
    "LOGIN_MAX_FAILURES_GLOBAL": "30",
    "LOGIN_GLOBAL_WINDOW_SECONDS": "600",
    "ENABLE_HEURISTIC_PROFIT_PER_HOUR": "false",
    "HEURISTIC_VOLUME_WINDOW_HOURS": "1.0",
    "REFRESHER_ENABLED": "true"
  }
  // secrets (never in this file): CRAFTERSMC_API_KEY, SITE_PASSWORD, SESSION_SECRET (>= 32 random bytes)
  //   -> `wrangler secret put <NAME>`
}
```

Per-tick quota is simply `ITEMS_PER_TICK` (or the warm-up value), reduced by whatever the rolling guard allows. Carry over any other existing config key the audit shows is still used. Add an `[env.staging]` block with a separate Worker name (`bz-flip-api-staging`), its own empty D1, its own secrets, and `REFRESHER_ENABLED=false`.

`apps/web/wrangler.jsonc` (a Wrangler file is the source of truth for the Pages project once used; needs Wrangler 3.45+):

```jsonc
{
  "name": "bz-flip-web",
  "pages_build_output_dir": "./public",
  "compatibility_date": "2026-10-11",
  "services": [{ "binding": "BACKEND", "service": "bz-flip-api" }],
  "env": {
    "preview": { "services": [{ "binding": "BACKEND", "service": "bz-flip-api-staging" }] }
  }
}
```

Deploy order matters: the Worker must exist before Pages is deployed, because the binding references it by name.

## 8. Data model (D1)

Base every table on the existing `app/db.py`; the shapes below are the intent, not a replacement for reading it.

```sql
CREATE TABLE catalog (            -- live API only, never a static list
  item_id TEXT PRIMARY KEY, display_name TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
);
CREATE TABLE item_state (         -- one row per item; replaces the in-memory cache
  item_id TEXT PRIMARY KEY,
  buy_order_price REAL, sell_offer_price REAL, buy_volume INTEGER, sell_volume INTEGER,
  weekly_average_price REAL, spread REAL, tax_amount REAL, profit_per_flip REAL, roi_percent REAL,
  best_buy_quantity INTEGER, best_sell_quantity INTEGER,
  state_hash TEXT, last_success_at INTEGER, last_attempt_at INTEGER,   -- last_attempt_at drives the rotation
  status TEXT NOT NULL DEFAULT 'pending',   -- ok | stale | not_populated | invalid | error | pending
  consecutive_failures INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  priority INTEGER NOT NULL DEFAULT 0       -- >0 = bumped; higher = sooner; cleared on success
);
CREATE TABLE item_history (       -- insert only when the mapped state changes
  item_id TEXT NOT NULL, captured_at INTEGER NOT NULL,
  buy_order_price REAL, sell_offer_price REAL, buy_volume INTEGER, sell_volume INTEGER,
  spread REAL, tax_amount REAL, profit_per_flip REAL, roi_percent REAL, state_hash TEXT NOT NULL,
  PRIMARY KEY (item_id, captured_at)
) WITHOUT ROWID;
CREATE TABLE favorites (item_id TEXT PRIMARY KEY, created_at REAL NOT NULL);
CREATE TABLE upstream_log (ts INTEGER PRIMARY KEY) WITHOUT ROWID;      -- one row per upstream request; feeds the rolling guard
CREATE TABLE login_failures (ip TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (ip, ts)) WITHOUT ROWID;
CREATE TABLE refresher_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- keys: enabled, warmup_done, lease_until, backoff_until, consecutive_429s, upstream_auth_failed,
--       last_catalog_refresh_at, last_prune_at, last_tick_at
```

Migrations run through `wrangler d1 migrations apply`. Money math stays decimal-safe in code; D1 stores REAL for display/history, matching what Flask stored. Use SQLite's case-sensitive `=` on item IDs.

## 9. Refresher: the scheduled tick (`refresher.ts`)

`scheduled()` runs once per minute. It is the only code that calls upstream.

**Tick algorithm:**

1. Read `refresher_meta`. Exit immediately if `enabled` is false (the D1 kill switch, no redeploy needed), `REFRESHER_ENABLED` is false, or `backoff_until` is in the future.
2. **Lease:** atomically `UPDATE refresher_meta SET value=:now+90s WHERE key='lease_until' AND CAST(value AS INTEGER) < :now`; if no row changed, exit. This prevents overlap if a tick runs long or cron fires twice.
3. **Upstream-auth failure mode:** if `upstream_auth_failed` is set, allow at most one probe request per 10 minutes; a success clears the flag. Otherwise exit.
4. **Catalog:** if the catalog is missing or older than `STATIC_METADATA_TTL_SECONDS`, fetch it in this tick (it counts toward the rolling guard and uses one slot of this tick's quota), upsert `catalog`, insert placeholder `item_state` rows for new IDs (`last_attempt_at` NULL).
5. **Quota:** `WARMUP_ITEMS_PER_TICK` while `warmup_done` is unset, else `ITEMS_PER_TICK`; then cap by `UPSTREAM_WINDOW_MAX − count(upstream_log where ts > now − UPSTREAM_WINDOW_SECONDS)`. If the allowance is ≤ 0, exit. Set `warmup_done` the first time selection finds no never-fetched item.
6. **Select** the items to fetch:
   `SELECT item_id FROM item_state WHERE item_id IN (SELECT item_id FROM catalog) AND status != 'invalid' ORDER BY priority DESC, COALESCE(last_attempt_at, 0) ASC, item_id LIMIT :quota`
   Do **not** sort favorites ahead of everything else: a favorite fetched a minute ago would keep winning and starve the rest. Favorites are bumped through `priority` only when added. (Match any additional favorites behavior found in the audit; an optional more-frequent favorites refresh is Q-D.)
7. For each selected item, **sequentially**, with `UPSTREAM_REQUEST_DELAY_SECONDS` between requests: call details, map, record the result. Buffer D1 writes and flush in one `DB.batch` at the end of the tick: upsert `item_state` (always set `last_attempt_at`), insert `item_history` only if `state_hash` differs from the stored one, insert the `upstream_log` row.
8. Release the lease and write `last_tick_at`.
9. Once per day (check `last_prune_at`), delete `item_history` rows older than `SNAPSHOT_RETENTION_DAYS`, `upstream_log` rows older than 1 hour, and `login_failures` rows older than 1 day, in bounded batches (deletes count as writes).

**Error handling** (mirror the existing behavior; this is the contract from the API reference):

| Upstream result | Action |
|---|---|
| `200`, `success: true` | Accept; set `last_success_at`, `last_attempt_at`, `priority = 0`, `consecutive_failures = 0`, `status = ok`. `success: false` is a failure, never data. |
| `429` | **Stop the whole tick.** Do not update that item's `last_attempt_at`, so it stays at the front. Set `backoff_until` = `Retry-After` if present, else exponential from 5 min doubling to a 1 h cap (`consecutive_429s` in meta), with jitter. Not counted as an item failure. Reset `consecutive_429s` on the next success. |
| `404` | "Not populated yet": keep previous state, `status = not_populated`, update `last_attempt_at` (it is retried next cycle). |
| `400` | Invalid ID: `status = invalid`; excluded from selection until the catalog changes. |
| `401` / `403` | Set `upstream_auth_failed`, stop calling upstream, surface in `/api/status`; recovery per tick step 3. Do not spin. |
| `5xx`, timeout, network error | No in-tick retry (a long cycle makes next-cycle retry cheap). Increment `consecutive_failures`, update `last_attempt_at`; mark `stale`/`error` once `consecutive_failures ≥ UPSTREAM_MAX_RETRIES` or the age passes `STALE_AFTER_SECONDS`. Keep the last good values; never write nulls or zeros because a request failed. |

**Favorite bump:** `POST /api/favorites` validates the ID against `catalog`, writes `favorites`, then sets `item_state.priority = (SELECT COALESCE(MAX(priority),0)+1 FROM item_state)` for that item. It does not call upstream. The item is fetched on the next tick (≤ 1 minute).

**Manual control (no redeploy):** `UPDATE refresher_meta SET value='0' WHERE key='enabled'` pauses refreshing; `'1'` resumes. Document both `wrangler d1 execute` commands in the README runbook.

## 10. Backend API surface

Keep every existing path and payload shape so the frontend changes are minimal, and add the auth routes:

| Method | Path | Gate | Source |
|---|---|---|---|
| POST | `/api/login` | public (rate-limited) | verify password, set session cookie |
| POST | `/api/logout` | public | clear cookie |
| GET | `/api/session` | public | `200 {authenticated:true}` or `401` |
| GET | `/api/market` | session | `item_state` joined with `catalog`, derived metrics precomputed at write time, filtered/sorted by `services.ts` |
| GET | `/api/items/{item_id}` | session | current state + history points |
| GET | `/api/history/{item_id}?window=24h` | session | `item_history` |
| GET | `/api/items/catalog` | session | `catalog` (display names) |
| GET | `/api/favorites` | session | `favorites` |
| POST | `/api/favorites` | session | validate, write D1, set `priority` |
| GET | `/api/status` | session | `refresher_meta` + counts from `item_state` |

`/api/status` keeps its existing `queueProgress` shape (`X/N refreshed`, N = catalog size; during warm-up X counts items fetched at least once, afterwards X = N) and adds: `warmup`, `itemsPerTick`, `estimatedCycleSeconds`, `oldestItemAgeSeconds`, `windowUsed`/`windowMax`, `upstreamAuthFailed`, `backoffUntil`, `refresherEnabled`.

POST payloads are unchanged: `{ "itemId": "...", "isFavorite": true }` or `{ "favorites": [...] }`. Hosted hardening: every `itemId` must exist in `catalog` (exact, case-sensitive), the favorites set is capped at `MAX_FAVORITES`, bodies are size-limited, `Content-Type` must be `application/json`, unknown JSON fields are ignored.

ETag/304 is preserved. Compute the ETag from a hash of the serialized body and keep a per-isolate memo of the market response for ~10 s so bursts do not multiply D1 reads. **Authenticated responses use `Cache-Control: private, no-store`-class headers appropriate to the existing ETag flow (`private, max-age=0, must-revalidate` with `ETag` is fine) and `Vary: Cookie`; never allow shared caching of gated responses.** Do not rely on the Cache API (not dependable on `pages.dev` hostnames, and not needed).

## 11. Pages Function proxy (`apps/web/functions/api/[[path]].ts`)

```ts
interface Env { BACKEND: Fetcher }

const WRITABLE = new Set(["/api/favorites", "/api/login", "/api/logout"]);

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const { pathname } = new URL(request.url);
  const readOnly = request.method === "GET" || request.method === "HEAD";
  const writable = request.method === "POST" && WRITABLE.has(pathname);
  if (!readOnly && !writable) return new Response("Method Not Allowed", { status: 405 });

  const headers = new Headers(request.headers);
  // Always overwrite: the Worker uses this for login throttling and must never trust a client-supplied value.
  headers.set("X-BZ-Client-IP", request.headers.get("CF-Connecting-IP") ?? "");

  try {
    return await env.BACKEND.fetch(new Request(request, { headers })); // Cookie in, Set-Cookie/ETag/Cache-Control out, untouched
  } catch {
    return Response.json({ error: "backend_unavailable" }, { status: 502 });
  }
};
```

- No business logic, no upstream calls, no secrets in this file. Authentication is enforced in the Worker, not here.
- `public/_routes.json` limits Function invocation to `/api/*`, so static assets never invoke a Function and stay free and unlimited.
- Phase 4 must verify the Worker receives the cookie, `Set-Cookie` reaches the browser, and `X-BZ-Client-IP` is populated; if the header is empty in some path, login throttling falls back to the global limit only.

## 12. Frontend changes (`apps/web/public`)

1. Convert `index.html` to fully static; fix asset paths; no inline `<script>` or inline `style=` attributes (the CSP forbids them).
2. **Login overlay:** on load call `GET /api/session`; on `401` show a password form that `POST`s `/api/login`; on success load the dashboard. Any later `401` from the API returns to the overlay. Add a small "Log out" control. The password is never stored in JS, `localStorage`, or the URL.
3. **Polling must respect the shared 100k/day request pool.** `/api/status` every 60 s (was 5 s), `/api/market` every 5 minutes with `If-None-Match`; both paused while `document.hidden`, one fetch on becoming visible.
4. The queue chip denominator comes from `/api/status` (catalog size), not a constant. During warm-up show "Loading prices: X/N". Afterwards show "Rotating through N items, full cycle about 2 h 20 min", computed from `estimatedCycleSeconds`.
5. **Rewrite freshness copy.** Replace "refreshed every 10 minutes" with wording driven by `/api/status`, for example "Each item is refreshed about every {cycle}; newest data first for favorites." Show each item's age prominently and mark items older than the stale threshold with the existing stale styling.
6. **Render all upstream-derived text (item IDs, display names, error messages) with `textContent` / DOM APIs, never `innerHTML` or template-literal HTML.** Upstream data is untrusted.
7. Handle `502` and `upstreamAuthFailed` with a visible, non-blocking banner.
8. Load Chart.js from `/vendor/chart.umd.min.js` (same origin).

## 13. Security

### 13.1 Access model

The site is public on `*.pages.dev` and gated by one shared password. The gate protects the data and the write endpoints (the Pages shell itself is static and public; it contains no data and shows a login form). To gate the HTML as well, set `_routes.json` to `"include": ["/*"]` and add the same cookie check to the Function, at the cost of every page and asset request counting toward the 100k/day pool.

- The user chose a short numeric password. The value is set once with `wrangler secret put SITE_PASSWORD` (the coding agent must not ask for it, store it, echo it, or write it into any file). **Do not hard-code it in source or in frontend JS**: anything in the repo or shipped JS is readable by every visitor, which would make the gate decorative.
- **Login flow (Worker, `auth.ts`):**
  1. `POST /api/login` with JSON `{password}`. Reject if `Content-Type` is not JSON or the body exceeds ~1 KB.
  2. Fail closed if `SITE_PASSWORD` or `SESSION_SECRET` is unset.
  3. Throttle first, before comparing: reject with `429` and `Retry-After` if the client IP (from `X-BZ-Client-IP`) has `LOGIN_MAX_FAILURES_PER_IP` failures in the last `LOGIN_LOCK_SECONDS`, or if the global count exceeds `LOGIN_MAX_FAILURES_GLOBAL` in `LOGIN_GLOBAL_WINDOW_SECONDS`. (The global cap can lock the owner out during an attack; that trade-off is accepted and documented.)
  4. Compare with a constant-time comparison (for example compare SHA-256 digests with `crypto.subtle.timingSafeEqual`, or an equivalent that does not short-circuit). Return the same generic `401 {"error":"invalid_credentials"}` for every failure and record a `login_failures` row.
  5. On success set the cookie: `bz_session=<exp>.<HMAC-SHA256(key, exp)>` where `key` is derived from `SESSION_SECRET` **and** `SITE_PASSWORD`, so changing either secret logs everyone out. Flags: `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=SESSION_TTL_SECONDS`.
- **Gate middleware:** verify the HMAC with `crypto.subtle.verify` and check expiry on every gated request; return `401` fast, with no D1 access, so unauthenticated floods stay cheap.
- **CSRF:** `SameSite=Strict` plus, on every `POST`, require `Content-Type: application/json` and reject requests whose `Origin` header is present and does not match the site's own origin.

### 13.2 Security checklist

| Area | Rule | How |
|---|---|---|
| Transport | HTTPS only | `*.pages.dev` is HTTPS; keep the `Secure` cookie flag so the session never travels over HTTP. |
| Headers | Lock the browser down | `public/_headers`, below. |
| Third-party code | No external scripts | Vendor Chart.js into `public/vendor/` and note the pinned version; if a CDN must be used, pin the version and add `integrity`/`crossorigin` (SRI) and put that exact origin in the CSP. |
| XSS | Treat upstream data as hostile | `textContent` only (§12.6); no `innerHTML`, `eval`, or inline handlers; the CSP backs this up. |
| Input validation | Validate server-side | Item IDs must exactly match a `catalog` row; cap body sizes and favorites count; require JSON content type; ignore unknown fields. |
| Sessions | Short-lived secrets, safe cookie | Flags in §13.1; rotate `SESSION_SECRET` to force a global logout. |
| Brute force | Throttle in the app | §13.1 lockouts. Cloudflare WAF rate-limiting rules need a zone you own, so they are **not available on `*.pages.dev`**; the in-Worker limiter is the only throttle until a custom domain exists. |
| Quota exhaustion | Anyone can burn the free request pool | Unauthenticated hits still count toward the 100k/day Workers pool shared with the cron ticks; keep the 401 path D1-free, keep static assets off Functions, and accept that a flood can pause refreshing until 00:00 UTC. A custom domain (WAF rules) or Workers Paid are the real fixes. |
| Secrets | Never in git or logs | `.dev.vars` and `.env` git-ignored; run a secret scan (for example `gitleaks`) over the full history before the first push; never paste the API key into chat or issues; rotate it immediately if exposed; never log request bodies, cookies, or full upstream error bodies. |
| Errors | No internals in responses | Generic `500`/`502` JSON; stack traces and upstream error text go to Workers Logs only, redacted. |
| Backend exposure | Worker is unreachable directly | `workers_dev=false`, `preview_urls=false`, no routes; only the service binding reaches it. |
| Fail closed | Missing config denies access | No `SITE_PASSWORD`/`SESSION_SECRET` means no logins, in every environment. |
| Previews/staging | Public URLs, separate state | Pages preview deployments bind to `bz-flip-api-staging` (empty D1, refresher off, own secrets, different password). |
| Search engines | Keep the site out of indexes | `X-Robots-Tag: noindex, nofollow` header and a `robots.txt` with `Disallow: /`. |
| Accounts | Protect the deployer | Enable 2FA/passkeys on the Cloudflare and GitHub accounts; use a scoped API token (Workers, D1, Pages edit only) for any CI instead of the global key. |
| Dependencies | Small, pinned, audited | Few packages, lockfile committed, pinned Wrangler, `npm audit` and Dependabot/Renovate on the repo. |
| Data minimization | Store little | No personal data; favorites are item IDs only. |

`public/_headers` (assumes Chart.js is vendored and there are no inline scripts or styles):

```
/*
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  X-Robots-Tag: noindex, nofollow
```

## 14. Phases and gates

**Phase 0: Baseline (local, no Cloudflare).**
Commit the uncommitted work (git only has the initial commit) and tag it `pre-cloudflare`. Run `pytest`; get `test_api_favorites_and_catalog` green or document why not. With the user's local key, fetch the real catalog once and record exact ID casing and item count (280 vs 285), resolving the casing question in `cold_start_summary.md`. Run a secret scan over the repo history. Generate golden fixtures from the Flask app (adapter output, profit output, a full `/api/market` payload for fixed fixtures) into `fixtures/golden/`. Write `docs/PARITY.md` (§4 audit).
*Gate:* tests green, no secrets in history, golden fixtures committed, casing and item count recorded.

**Phase 1: Scaffold and pure logic.**
Create the workspaces, the Worker skeleton, `0001_init.sql`, config parsing. Port adapter, profit, display-name, and filter/sort logic with golden-parity tests.
*Gate:* TypeScript output equals the Flask golden output for every fixture, including the missing-side, zero-buy-price, multi-entry order book, and budget-cap cases.

**Phase 2: D1 data layer, auth, and read routes.**
Implement `db.ts`, `routes.ts`, `auth.ts` (login, cookie, gate, lockouts), ETag/304, memoization. Seed a local D1 from fixtures.
*Gate:* `wrangler dev` serves every `/api/*` route with payloads identical in shape to Flask; gated routes return `401` without a cookie; login/lockout behave per §13.1; no upstream code is reachable from any route.

**Phase 3: Scheduled refresher.**
Implement the tick, lease, ordering, rolling guard, error table, favorite priority, warm-up, prune, and the D1 kill switch against a **mock upstream** (no live key). Trigger ticks locally via Wrangler's scheduled-handler test endpoint.
*Gate:* tests prove warm-up fetches 6 per tick and steady state 2, never more than 30/10 requests per simulated 5 minutes, the rolling guard blocks request 39 inside 300 s, 429 halts the tick and sets backoff, no overlap under a held lease, favorites jump the queue without starving others, every item is attempted once per ~N/2 ticks, history dedup works, and **measured CPU per tick (p50/p99) and projected daily D1 writes/reads are recorded** against §5.

**Phase 4: Pages frontend and proxy.**
Static conversion, vendored Chart.js, login overlay, Function, `_routes.json`, `_headers`, polling and copy changes. Run both locally: `npx wrangler dev` in `apps/api`, then `npx wrangler pages dev ./public --service BACKEND=bz-flip-api` in `apps/web`.
*Gate:* the full UI works end to end locally against the mock-fed Worker (login, search, sort, filters, budget cap, detail view and chart, favorites, warm-up and steady-state copy); the cookie round-trips through the Function; the CSP produces no console violations.

**Phase 5: Staging deploy.**
**USER ACTION:** `wrangler login`; create the D1 databases; set secrets (`CRAFTERSMC_API_KEY` for production only; `SITE_PASSWORD` and `SESSION_SECRET` per environment, with `SESSION_SECRET` generated randomly, for example `openssl rand -base64 48`).
Deploy the staging Worker (refresher off) and the Pages preview. Before enabling any refresher, stop the local Flask app so only one process uses the key. Do one live catalog fetch and one details fetch from the Worker to confirm auth, header, and ID casing. Verify lockout behavior against staging.
*Gate:* live probe succeeded; findings recorded in `docs/API_NOTES.md`; unauthenticated `/api/market` returns `401`; the sixth wrong password from one IP returns `429`.

**Phase 6: Production cutover.**
Deploy the production Worker, then Pages. Run `scripts/export_sqlite_to_d1.py` to import **favorites only** (history is not imported). Enable the refresher; the first ticks start warm-up.
*Gate:* warm-up completes in about 47 minutes with zero 429s; afterwards the oldest item age stays under the derived stale threshold; the rotation visibly advances 2 items per minute; unauthenticated access is blocked; daily usage trends inside §5.

**Phase 7: Observability and docs.**
Structured logs per tick (items fetched, outcome counts, window usage, D1 `meta` counts). Rewrite `README.md` with local dev, deploy, key and password rotation, the `enabled` control, the stronger-passphrase recommendation, and rollback. Delete `legacy/` after a week of stable operation.

## 15. Tests

Use vitest with `@cloudflare/vitest-pool-workers`. No test calls the live API or needs a key.

- **Golden parity:** adapter, profit (tax, spread, net profit, ROI, null on missing side or zero buy price), budget-cap quantity, ranking order, display-name derivation.
- **Adapter:** max buy / min sell across multiple entries; `success: false` rejected.
- **Refresher (fixed clock, mock fetch, in-memory D1):** warm-up vs steady quotas; never more than 30/10 requests per simulated 5 minutes; rolling guard at 38; sequential only; ordering by `priority` then oldest `last_attempt_at`; favorites do not starve others; new catalog items go first; 429 halts the tick, sets `Retry-After`/exponential backoff, leaves the item at the front; 404 retried next cycle; 400 excluded; 401/403 sets `upstream_auth_failed` with one probe per 10 minutes; 5xx marks stale after `UPSTREAM_MAX_RETRIES` with last-good values kept; lease prevents overlap and expires if a tick dies; kill switch stops calls within one tick; catalog refreshed only when older than the TTL; prune removes expired rows.
- **Auth:** correct password sets a cookie with all required flags; wrong password returns a generic `401` and records a failure; per-IP and global lockouts return `429` with `Retry-After`; expired, tampered, or wrong-key cookies are rejected; changing `SITE_PASSWORD` or `SESSION_SECRET` invalidates old cookies; missing secrets deny all logins; gated routes return `401` without touching D1; `POST` with a foreign `Origin` or a non-JSON content type is rejected.
- **Routes:** no route invokes the upstream client (spy asserts zero calls); ETag/304 and `Vary: Cookie`; favorites validation (unknown ID, over cap, bad body); history windows (1h/24h boundary behavior as in the original plan).
- **History writes:** unchanged state writes no history row; changed state writes exactly one.
- **Proxy:** method and path allowlist (405), pass-through of `Cookie`/`Set-Cookie`/`If-None-Match`/`ETag`, inbound `X-BZ-Client-IP` is overwritten, `502` mapping.
- **Frontend (manual checklist, no framework):** hostile item names render as text; no CSP violations; login overlay appears on `401`.

## 16. Acceptance criteria

1. Only the scheduled tick calls CraftersMC; grep shows no other upstream call site.
2. The browser never contacts CraftersMC or the Worker directly; the Worker has no public hostname.
3. The API key, site password, and session secret exist only as Worker secrets and `.dev.vars` (git-ignored); not in source, frontend JS, or repo history.
4. Auth uses `X-API-Key`; item IDs are stored and sent verbatim.
5. Concurrency is 1; warm-up ≤ 30 and steady state ≤ 10 requests per 5 minutes; the rolling guard at 38 per 300 s is active; no 429s over two full cycles.
6. Warm-up fills the dashboard in under ~1 hour; afterwards 2 items per minute rotate through the whole catalog; the UI shows warm-up progress, the derived cycle length, and per-item age with accurate copy.
7. Favorites persist in D1, survive redeploys, and are fetched within about a minute of being added without starving other items.
8. `/api/*` payloads match the Flask golden fixtures; ETag/304 works.
9. Failures keep last-good data and mark it stale; nothing is overwritten with nulls or zeros.
10. History is written only on change and pruned to 7 days.
11. Every gated route returns `401` without a valid session; login is throttled; cookies carry `HttpOnly`, `Secure`, `SameSite=Strict`; a missing secret denies all logins.
12. The security headers in §13.2 are served; the CSP causes no violations; Chart.js is vendored; item names render as text.
13. The `enabled` control and the key and password rotation paths work without a code redeploy.
14. Measured CPU per tick and daily D1/Workers usage are inside the free limits, or the user has been told which paid-plan step is needed and why.
15. Only one environment has the refresher enabled for the key.

## 17. Risks

- **The 4.5 h figure does not match 2 items/min** (§2); the default gives a 2 h 20 min cycle. One config value changes it.
- **Weak shared password.** Four digits are guessable; the lockouts only slow guessing. The gate does not protect exclusive information, but a successful guesser could still mutate favorites and reorder the queue.
- **Free-plan request pool is shared by visitors, attackers, and the cron ticks.** A flood can pause refreshing until 00:00 UTC. WAF rate limits need a custom domain, which the user declined; Workers Paid raises the quota.
- **CPU per tick on the Free plan (10 ms)** is unmeasured. Ticks are small by design (2–6 items) and Phase 3 gates on a measurement; Workers Paid is the clean fix.
- **Cron timing is approximate.** Ticks can run slightly late or bunch; the lease and the rolling guard keep upstream traffic inside the limit regardless.
- **Rate-limit semantics are unconfirmed:** the ~40 per 5 minutes figure was measured from the user's PC. Scope (per key vs per IP), window type, and behavior from Cloudflare's egress addresses are unknown until Phase 5; steady state uses a quarter of it.
- **Numeric parity:** JavaScript floats and `big.js` rounding can differ from Python `Decimal` at the margins; golden tests are the defense.
- **Pages is in a transition period:** Cloudflare's guidance now favors Workers with static assets for new projects. Fine today; the thin proxy keeps a later move cheap.
- **Order-book and volume semantics, tax base and rounding, and the missing freshness timestamp** are unchanged open questions from the original plan; this migration does not resolve them.

## 18. Decisions and open questions

**Decided by the user:** public site with a shared-password gate (Q1); no custom domain, so `*.pages.dev` (Q2); local history is not imported, favorites only (Q3); 2 items per minute rotation (Q4); security tips included (Q5, §13).

**Defaults applied without an answer:** stay on Workers Free; keep the Flask app in `legacy/` until a week after cutover, then delete it (its refresher must never run while the hosted one is on); favorites get no extra refresh beyond the add-time bump.

**Still open (cheap to change later):**
- **Q-A.** Keep 2 items/min (2 h 20 min cycle, default) or use 1 item/min for the ~4.5 h cycle you described?
- **Q-B.** Do you want to use a longer passphrase instead of four digits (recommended; costs one login per 30 days)?
- **Q-C.** Gate only the data (default) or the HTML shell too (costs request quota)?
- **Q-D.** Refresh favorites more often than the normal rotation (for example every 30 minutes)? Default: no.

## 19. Non-goals

No second backend framework, no frontend framework or build step, no Durable Objects or queue/workflow products, no price alerts, no automated trading, no data sources other than CraftersMC, no accounts or per-user state (one shared password only), no custom domain, no WAF configuration.

## 20. References (checked 2026-10-11)

- Workers limits (CPU, subrequests, cron): https://developers.cloudflare.com/workers/platform/limits/
- Pages Functions bindings and service bindings: https://developers.cloudflare.com/pages/functions/bindings/ and https://developers.cloudflare.com/workflows/build/call-workflows-from-pages/ (shows the `services` config from a Pages project)
- Pages Wrangler configuration: https://developers.cloudflare.com/pages/functions/wrangler-configuration/
- Pages Functions pricing: https://developers.cloudflare.com/pages/functions/pricing/
- Workers vs Pages compatibility matrix: https://developers.cloudflare.com/workers/static-assets/compatibility-matrix
- Migrating Pages to Workers: https://developers.cloudflare.com/workers/static-assets/migrate-from-pages/
- D1 pricing: https://developers.cloudflare.com/d1/platform/pricing/
- Python Workers GA coverage (secondary source): https://www.technobezz.com/news/cloudflare-python-workers-general-availability
