# BZ Flip — Reference Guide

Consolidated from: `CLOUDFLARE_MIGRATION_PLAN.md`, `CLOUDFLARE_FIX_GUIDE.md`, `docs/API_NOTES.md`, `docs/PARITY.md`, `cloudflare-setup.md`, `PROJECT_SUMMARY.md`, `cold_start_summary.md`, `session_summary.md`.

---

## 1. Architecture

```
Browser ──► Pages (bz-flip-web)   https://<project>.pages.dev
              ├─ static files: index.html, app.js, styles.css, vendor/chart.js
              └─ Function  functions/api/[[path]].ts  (thin proxy only)
                     │  service binding: BACKEND
                     ▼
            Worker (bz-flip-api)
                     ├── fetch()     : password gate, /api/* reads, POST /api/favorites
                     ├── scheduled() : cron every minute → refresh tick
                     ├──► D1 (bz-flip-db)   item_state, item_history, catalog, favorites,
                     │                      upstream_log, login_failures, refresher_meta
                     └──► api.craftersmc.net  (called ONLY from the scheduled tick)
```

**Key invariants — never violate these:**

| # | Rule |
|---|------|
| 1 | Only the scheduled tick calls CraftersMC. No route handler ever calls upstream. |
| 2 | The Worker has no public URL (`workers_dev=false`, `preview_urls=false`, no routes). |
| 3 | Secrets (`CRAFTERSMC_API_KEY`, `SITE_PASSWORD`, `SESSION_SECRET`) exist only as Worker secrets and `.dev.vars` (git-ignored). Never in source code, git history, or frontend JS. |
| 4 | Upstream concurrency is always 1. No fan-out. |
| 5 | Item IDs are stored and sent **verbatim** — always `lower_snake_case`. Never alter casing. |
| 6 | Only one environment may have the refresher enabled per API key (staging defaults to disabled). |
| 7 | The gate fails closed: missing `SITE_PASSWORD` or `SESSION_SECRET` denies all logins. |

---

## 2. Key Files

| File | Purpose |
|------|---------|
| `apps/api/src/index.ts` | Worker entry: `fetch` → gate + router; `scheduled` → tick |
| `apps/api/src/auth.ts` | HMAC-SHA256 session cookie, lockouts, CSRF |
| `apps/api/src/routes.ts` | Hand-rolled router for 9 `/api/*` paths, ETag/304, ~10s memo |
| `apps/api/src/services.ts` | `getMarketData`, `getItemDetail`, `getHistorySeries` over D1 |
| `apps/api/src/store.ts` | D1 queries, refresher write helpers (lease, rotation, batch writes) |
| `apps/api/src/refresher.ts` | Scheduled tick: lease, item selection, rolling guard, error table, warm-up, prune |
| `apps/api/src/api-client.ts` | Upstream client: two endpoints, `X-API-Key`, timeout, status→error taxonomy |
| `apps/api/src/bazaar-adapter.ts` | Upstream→domain mapping (`deriveDisplayName`, `extractBestOrderBook`, `computeStateHash`) |
| `apps/api/src/profit.ts` | Money math — **`big.js` with `Big.RM=1` (ROUND_HALF_UP)** |
| `apps/api/src/numeric.ts` | Python/JS numeric compat: `pythonFloatRepr`, `dumpsLikePython`, `isoUtc` |
| `apps/api/src/config.ts` | Typed config with env overrides, bounds clamping, derived `estimatedCycleSeconds` |
| `apps/api/migrations/0001_init.sql` | D1 schema (catalog, item_state, item_history, favorites, upstream_log, login_failures, refresher_meta) |
| `apps/api/migrations/0002_budget_columns.sql` | Adds `candidate_quantity` and `required_budget` to `item_state` |
| `apps/api/seed/development.sql` | Local dev seed (11 items). **Never apply to production.** |
| `apps/web/public/index.html` | Static dashboard shell + login overlay |
| `apps/web/public/app.js` | Dashboard logic: polling, search, sort, filters, favorites, detail modal, Chart.js |
| `apps/web/public/styles.css` | Dark/light mode, responsive table/cards |
| `apps/web/functions/api/[[path]].ts` | Thin proxy: method/path allowlist, sets `X-BZ-Client-IP`, passes Cookie/Set-Cookie/ETag through |
| `apps/web/wrangler.jsonc` | Pages config with service binding `BACKEND -> bz-flip-api` |
| `fixtures/golden/` | Golden test fixtures generated from Flask. Used by Vitest logic tests. **Do not delete.** |

---

## 3. Developer Commands

### Setup
```powershell
# Load DSH toolchain (no system Node needed)
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\scripts\dev-env.ps1

# Install dependencies
pnpm install   # or: corepack pnpm install
```

### Testing
```powershell
# Fast pure-logic tests (127 tests, no Worker bindings needed)
pnpm --filter bz-flip-api test:logic
# or from apps/api:
npx vitest run --project logic

# Worker tests (needs workerd/D1)
pnpm --filter bz-flip-api test:workers

# TypeScript typecheck
npx tsc --noEmit  # from apps/api
```

### Local Development (two terminals)
```powershell
# Terminal 1: Worker
pnpm --filter bz-flip-api dev
# Terminal 2: Pages (proxies to Worker via service binding)
pnpm --filter bz-flip-web dev
```

### Deployment
```powershell
# Order matters: Worker must exist before Pages binds to it.

cd apps/api
npx wrangler d1 migrations apply bz-flip-db --remote   # Apply migrations first
npx wrangler deploy                                      # Deploy Worker
npx wrangler secret put CRAFTERSMC_API_KEY
npx wrangler secret put SITE_PASSWORD
npx wrangler secret put SESSION_SECRET

cd ../web
npx wrangler pages project create bz-flip-web --production-branch main  # First time only
npx wrangler pages deploy ./public --branch main
```

---

## 4. Operations & Diagnostic Runbook

### Check deployed state
```powershell
cd apps/api
npx wrangler whoami
npx wrangler d1 list
npx wrangler deployments list
npx wrangler secret list
```

### Watch live tick logs
```powershell
npx wrangler tail bz-flip-api --format pretty
```
A healthy tick prints `ran: true, fetched: 6` (warm-up) or `ran: true, fetched: 2` (steady). Wait up to 60 seconds between ticks.

### D1 diagnostic queries
```powershell
# Control state — check enabled, backoff, auth failure flags
npx wrangler d1 execute bz-flip-db --remote --command="SELECT key, value FROM refresher_meta"

# Item health breakdown
npx wrangler d1 execute bz-flip-db --remote --command="SELECT status, COUNT(*) AS n FROM item_state GROUP BY status"

# Recent upstream errors
npx wrangler d1 execute bz-flip-db --remote --command="SELECT item_id, status, last_error FROM item_state WHERE last_error IS NOT NULL LIMIT 10"

# Catalog size (expect ~285 real items; exactly 11 means seed data was applied)
npx wrangler d1 execute bz-flip-db --remote --command="SELECT COUNT(*) AS n FROM catalog"

# Check for seed data contamination (uppercase IDs = seed data)
npx wrangler d1 execute bz-flip-db --remote --command="SELECT item_id FROM catalog WHERE item_id GLOB '*[A-Z]*' LIMIT 5"

# Clear auth-failure and backoff flags after fixing root cause
npx wrangler d1 execute bz-flip-db --remote --command="UPDATE refresher_meta SET value='0' WHERE key IN ('upstream_auth_failed','backoff_until','consecutive_429s')"

# Pause / resume refresher without redeploy
npx wrangler d1 execute bz-flip-db --remote --command="UPDATE refresher_meta SET value='0' WHERE key='enabled'"
npx wrangler d1 execute bz-flip-db --remote --command="UPDATE refresher_meta SET value='1' WHERE key='enabled'"
```

### Tail error taxonomy

| `reason` in tick log | Meaning | Fix |
|----------------------|---------|-----|
| `no_credential` | `CRAFTERSMC_API_KEY` secret missing | `wrangler secret put CRAFTERSMC_API_KEY` |
| `catalog_auth_failed` | Catalog fetch got 401/403 | Check key and header; clear auth flag |
| `auth_probe_throttled` | Auth failure mode, one probe per 10 min | Fix key, then clear flag |
| `disabled_by_env` | `REFRESHER_ENABLED` is false/missing | Redeploy with `vars.REFRESHER_ENABLED = "true"` |
| `disabled_by_meta` | `enabled=0` in D1 | `UPDATE refresher_meta SET value='1' WHERE key='enabled'` |
| `backoff` | A 429 set a backoff window | Wait, or clear `backoff_until` |
| `window_exhausted` | Rolling guard (38 requests / 300 s) | Normal occasionally; persistent means another process using the key |
| `lease_held` | Another tick holds the lease | Normal occasionally; persistent → clear `lease_until` |
| `nothing_to_fetch` | Catalog empty | Check catalog fetch errors |

### Known runtime bugs (resolved)

**Illegal invocation on `fetch()`**: If `fetch` is stored as a class property (`this.fetchImpl = fetch`) and called as `this.fetchImpl(url)`, Cloudflare Workers throws `TypeError: Illegal invocation` because `this` is the class instance, not `globalThis`. Fix: wrap in arrow function.
```ts
// WRONG — breaks in workerd
this.fetchImpl = options.fetchImpl ?? fetch;

// CORRECT — preserves global context
const raw = options.fetchImpl ?? fetch;
this.fetchImpl = (input, init) => raw(input, init);
```

---

## 5. Refresh Model

| Mode | When | Items per tick | Upstream rate |
|------|------|---------------|--------------|
| **Warm-up** | Until every catalog item has been fetched once | 6 (`WARMUP_ITEMS_PER_TICK`) | 30 / 5 min |
| **Steady rotation** | Afterwards, forever | 2 (`ITEMS_PER_TICK`) | 10 / 5 min |

- 285 items ÷ 6/min warm-up → **~48 minutes** to fill the dashboard.
- 285 items ÷ 2/min steady → **~2 h 22 min** full rotation cycle.
- Rolling guard: maximum 38 upstream requests per 300 s (tracked in `upstream_log`).
- Items sorted by: `priority DESC, COALESCE(last_attempt_at, 0) ASC, item_id` — least recently attempted first.
- Favorites get a `priority` bump when added, moving them to the front of one tick.

---

## 6. Money Math & Parity Constraints

**Critical: these rules exist because Python and JavaScript float/rounding semantics differ.**

1. **Profit math uses `big.js` with `Big.RM = 1` (ROUND_HALF_UP).** Python's `Decimal(str(x)).quantize(q, ROUND_HALF_UP)` stringifies the double first — JS `toFixed` uses banker's rounding and **will silently diverge**.

2. **Two rounding rules — do NOT unify:**
   - `profit.ts`: half-up (`Big.RM = 1`)
   - Lookback diffs (price change %): banker's rounding (`round()` in Python)

3. **Sort semantics for `/api/market`:** `(has_value, value)` tuple — `asc` = nulls first, `desc` = nulls last. Stable sort. No `item_id` tiebreaker (input order from ranked snapshot breaks ties).

4. **State hash** covers only: `item_id`, `buy_order_price`, `sell_offer_price`, `buy_volume`, `sell_volume`. Weekly average and best quantities are excluded. Case-sensitive.

5. **Item IDs**: 285 `lower_snake_case` from live catalog. Store/send verbatim. `deriveDisplayName` title-cases for display only.

6. **ETag/304**: `sha256(versionHash:query_string)[:16]`, quoted. `Cache-Control: private, max-age=0, must-revalidate` + `Vary: Cookie`.

7. **Profit formula**: `profit_per_flip = sell_offer_price × 0.99 − buy_order_price` (1% tax on sell proceeds).

8. **Order book**: `best_buy_price = MAX(buyTopEntries[].price)`, `best_sell_price = MIN(sellTopEntries[].price)`. Do not trust index 0.

---

## 7. CraftersMC API Reference

**Base URL**: `https://api.craftersmc.net`

| Endpoint | Path |
|---------|------|
| Catalog | `GET /v1/resources/skyblock/bazaar/items` |
| Item details | `GET /v1/skyblock/bazaar/{itemId}/details` |

Note the **asymmetric prefix**: the catalog has `/v1/resources/...`, item details do not.

**Catalog response** (real envelope — not a bare array):
```json
{ "success": true, "items": ["mite_gel", "enchanted_sugar", ...] }
```

**Item details response**:
```json
{
  "success": true,
  "itemId": "enchanted_diamond",
  "buyTopEntries":  [{ "price": 1255.2999999999952, "quantity": 10433, "orderCount": 1 }],
  "sellTopEntries": [{ "price": 1314.6000000000004, "quantity": 83,    "orderCount": 1 }],
  "buyVolume": 51924,
  "sellVolume": 24978,
  "weeklyAveragePrice": 1293.2338676122909
}
```

**Rate limits**: ~40 requests / 5 minutes observed. Rolling guard set to 38/300s (25% headroom in steady state).

**Error status codes**:
| Status | Meaning | Tick action |
|--------|---------|------------|
| `400` | Invalid item ID | Mark `invalid`; exclude from selection |
| `401`/`403` | Auth failure | Set `upstream_auth_failed`; stop calling |
| `404` | Not populated yet | Mark `not_populated`; retry next cycle |
| `429` | Rate limited | Stop entire tick; set exponential backoff |
| `5xx`/timeout | Service error | Increment failures; mark stale after `UPSTREAM_MAX_RETRIES` |

---

## 8. Security Checklist

| Area | Rule |
|------|------|
| Transport | HTTPS only; `Secure` cookie flag always set |
| Headers | `_headers` file: CSP, X-Frame-Options, HSTS, X-Content-Type-Options, X-Robots-Tag |
| Third-party code | Chart.js vendored into `public/vendor/` (no CDN) |
| XSS | `textContent` only for upstream data; no `innerHTML` or `eval` |
| Sessions | `HttpOnly; Secure; SameSite=Strict; Path=/`; HMAC signed with `SESSION_SECRET + SITE_PASSWORD` |
| Brute force | Per-IP lockout (5 failures / 15 min) + global lockout (30 / 10 min) |
| Secrets | Never in git, source, or logs; `.dev.vars` git-ignored |
| Backend exposure | Worker unreachable publicly (`workers_dev=false`, `preview_urls=false`, no routes) |
| Fail closed | Missing `SITE_PASSWORD`/`SESSION_SECRET` → nobody can log in |
| Search indexing | `X-Robots-Tag: noindex, nofollow` + `robots.txt Disallow: /` |

---

## 9. Environment Variables & Secrets

### Worker secrets (never in git)
```
CRAFTERSMC_API_KEY   # upstream credential
SITE_PASSWORD        # shared gate password
SESSION_SECRET       # >= 32 random bytes; rotating logs everyone out
```
Set via: `wrangler secret put <NAME>`

Generate `SESSION_SECRET` on Windows:
```powershell
$b = New-Object byte[] 48
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
[Convert]::ToBase64String($b)
```

### Worker vars (in `wrangler.jsonc`)
| Var | Default | Description |
|-----|---------|-------------|
| `CRAFTERSMC_API_BASE_URL` | `https://api.craftersmc.net` | Base URL |
| `CRAFTERSMC_API_KEY_HEADER` | `X-API-Key` | Auth header name |
| `ITEMS_PER_TICK` | `2` | Steady rotation rate |
| `WARMUP_ITEMS_PER_TICK` | `6` | Warm-up rate |
| `UPSTREAM_WINDOW_MAX` | `38` | Rolling guard ceiling per 300 s |
| `UPSTREAM_WINDOW_SECONDS` | `300` | Rolling guard window |
| `UPSTREAM_REQUEST_DELAY_SECONDS` | `2` | Gap between requests in a tick |
| `UPSTREAM_TIMEOUT_SECONDS` | `15` | Fetch timeout |
| `UPSTREAM_MAX_RETRIES` | `3` | Consecutive failures before stale |
| `REFRESHER_ENABLED` | `true` | Kill switch (also controllable via D1) |
| `BAZAAR_TAX_RATE` | `0.01` | 1% sell tax |
| `SNAPSHOT_RETENTION_DAYS` | `7` | History pruning window |
| `SESSION_TTL_SECONDS` | `2592000` | 30 days |
| `MAX_FAVORITES` | `100` | Favorites cap |

---

## 10. Free Plan Budget Watch

| Resource | Daily budget | Estimated usage |
|----------|-------------|----------------|
| Workers requests | 100,000 | ~1,440 cron ticks + visitor requests |
| D1 rows written | 100,000 | ~10k–25k (state updates + history + logs) |
| D1 rows read | 5,000,000 | ~0.5M (tick selection + market API) |
| CPU per invocation | 10 ms | Measured OK; watch if tick expands |

> **Workers Paid ($5/month)** eliminates the 10ms CPU cap and raises request limits — recommended if the cron tick ever approaches the CPU cap or the site gets real traffic.

---

## 11. Known Issues & Code Debt (as of 2026-10-20)

| # | Issue | Location | Status |
|---|-------|----------|--------|
| 6.1 | Desktop shows table AND cards (CSS bug — `.cards-container` should be `display: none` by default) | `apps/web/public/styles.css` | Open |
| 6.2 | Login errors never appear (`.login-error { display: none }` + wrong JS toggle) | `styles.css`, `index.html`, `app.js` | Open |
| 6.3 | Budget Cap filter does nothing (values not persisted in D1) | `store.ts` (migration 0002 exists), `services.ts` | Partially fixed (migration created) |
| 6.4 | ETag essentially never returns 304 (body includes `generatedAt`) | `routes.ts` | Low priority |
| 6.6 | `getHistorySeries` ignores window (`Math.min` should be `Math.max`) | `services.ts` | Open |
| 6.7 | Extra `/api/market` calls from status poll when filter is active | `app.js` | Open |
| 6.8 | Quick Star toggle can unstar instead of add; keeps failed adds | `app.js` | Open |

---

## 12. Phase Status (as of 2026-10-20)

| Phase | Status |
|-------|--------|
| 0 — Baseline (tests, golden fixtures, casing resolved) | ✅ Done |
| 1 — Scaffold + pure logic (127 golden tests) | ✅ Done |
| 2 — D1 data layer, auth, read routes (199 total tests) | ✅ Done |
| 3 — Scheduled refresher (warm-up/steady, rolling guard, lease, prune) | ✅ Done |
| 4 — Pages frontend + proxy | ✅ Done (deployed) |
| 5 — Staging deploy | ✅ Done (production deployed, secrets set, live data flowing) |
| 6 — Production cutover | ✅ Done |
| 7 — Observability + docs | 🔄 In progress (this file) |
