# AGENTS.md — BZ Flip (CraftersMC Bazaar Flip Dashboard)

## Repository Overview

**Two coexisting applications** in one repo:
- **`app/`** — Legacy Flask + SQLite dashboard (runs locally via `python run.py`)
- **`apps/`** — Cloudflare migration target: Worker backend (`apps/api`) + Pages frontend (`apps/web`)

The Flask app remains the production dashboard until Phase 6 cutover. All new work targets `apps/`.

---

## Architecture (Cloudflare Target)

```
Browser ──► Pages (bz-flip-web)  https://<project>.pages.dev
             ├─ static files (index.html, app.js, styles.css, vendor/chart.js)
             └─ Function  functions/api/[[path]].ts  (thin proxy only)
                    │  service binding BACKEND
                    ▼
             Worker (bz-flip-api)  ── fetch()     : password gate, /api/* reads, POST /api/favorites
                         │         ── scheduled() : cron every minute → refresh tick
                         ├──► D1 (DB)  current state, history, favorites, catalog, request log, login failures
                         └──► api.craftersmc.net   (called ONLY from scheduled tick)
```

Key invariants:
- **Worker has no public URL** (`workers_dev=false`, `preview_urls=false`, no routes)
- **Only the scheduled tick calls upstream** — browser and Pages Function never do
- **Single shared password gate** (HMAC-SHA256 session cookie), enforced in Worker
- **Item IDs are `lower_snake_case` verbatim** — never change case, URL-encode in upstream paths

---

## Developer Commands

### Python (Flask app — legacy)
```bash
# Setup
python -m venv .venv
.venv\Scripts\activate          # Windows
pip install -r requirements.txt

# Run
python run.py                   # http://127.0.0.1:5000

# Test
pytest -v                       # 23 tests
```

### Node/TypeScript (Cloudflare app — apps/)
```bash
# Put DSH's bundled Node on PATH first (no system Node/npm here)
. .\scripts\dev-env.ps1         # or: $env:PATH = "<node bin>;$env:PATH"

# Install
pnpm install                    # from repo root

# TypeScript typecheck (both workspaces)
pnpm typecheck

# Test — two vitest projects in apps/api (run from repo root or apps/api)
pnpm test                       # all (logic + workers)
pnpm test:api                   # apps/api only
pnpm --filter bz-flip-api test:logic    # pure logic (Node, fast, 127 tests)
pnpm --filter bz-flip-api test:workers  # needs D1/workerd (57 tests)

# Local dev (two terminals)
# Terminal 1: Worker
pnpm --filter bz-flip-api dev
# Terminal 2: Pages (proxies to Worker via service binding)
pnpm --filter bz-flip-web dev

# Deploy (order matters: Worker must exist first)
pnpm --filter bz-flip-api deploy        # production
pnpm --filter bz-flip-api deploy:staging
pnpm --filter bz-flip-web deploy
pnpm --filter bz-flip-web deploy:preview

# D1 migrations
pnpm --filter bz-flip-api migrate:local
pnpm --filter bz-flip-api migrate:staging
pnpm --filter bz-flip-api migrate:remote
```

---

## Test Strategy (Critical)

**Two vitest projects in `apps/api/vitest.config.ts` — do not merge:**

| Project | Environment | Files | Purpose |
|---------|-------------|-------|---------|
| `logic` | Node | `test/**/*.logic.test.ts` | Pure functions (profit, adapter, config, numeric, services). **No Worker bindings.** Fast. 127 golden-parity tests. |
| `workers` | workerd (via `@cloudflare/vitest-plugin`) | `test/**/*.workers.test.ts` | Anything needing `env` (D1, fetch mocking, scheduled handler). 57 tests. |

- **Golden fixtures** in `fixtures/golden/` are generated from the Flask app (`scripts/generate_golden_fixtures.py`). They are the ground truth for parity.
- Run `pnpm --filter bz-flip-api test:logic` frequently during porting — it catches numeric/rounding divergences instantly.

---

## Key Files & Entry Points

### Worker (`apps/api/`)
| File | Purpose |
|------|---------|
| `src/index.ts` | Worker entry: `fetch` → gate + router, `scheduled` → tick |
| `src/auth.ts` | Password gate: HMAC-SHA256 session cookie, lockouts, CSRF, D1-free 401 path |
| `src/routes.ts` | Hand-rolled router for 9 `/api/*` paths, ETag/304, ~10s market memo |
| `src/services.ts` | `getMarketData` / `getItemDetail` / `getHistorySeries` over D1 |
| `src/store.ts` | D1 queries + refresher write helpers (lease, rotation selection, batch writes) |
| `src/refresher.ts` | Scheduled tick: lease, selection, rolling guard, error table, warm-up, prune |
| `src/api-client.ts` | Upstream client: two endpoints, `X-API-Key`, timeout, status→error taxonomy |
| `src/bazaar-adapter.ts` | Upstream→domain mapping (`deriveDisplayName`, `extractBestOrderBook`, `computeStateHash`, `adaptBazaarItem`) |
| `src/profit.ts` | Money math ported from `app/profit.py` — **`big.js` with `Big.RM=1` (ROUND_HALF_UP)** |
| `src/numeric.ts` | Python/JS numeric compat: `pythonFloatRepr`, `dumpsLikePython`, `isoUtc` |
| `src/config.ts` | Typed config with env overrides, bounds clamping, derived `estimatedCycleSeconds` |
| `migrations/0001_init.sql` | D1 schema (catalog, item_state, item_history, favorites, upstream_log, login_failures, refresher_meta) |
| `seed/development.sql` | Deterministic local seed generated by Flask adapter (11 items) |

### Pages (`apps/web/`)
| File | Purpose |
|------|---------|
| `public/index.html` | Static shell (converted from Jinja) + login overlay |
| `public/app.js` | Dashboard logic: polling (60s status, 5min market w/ ETag), search, sort, filters, favorites, detail modal, Chart.js |
| `public/styles.css` | Dark/light mode, responsive table/cards |
| `functions/api/[[path]].ts` | Thin proxy: method/path allowlist, overwrites `X-BZ-Client-IP`, passes Cookie/Set-Cookie/ETag through |
| `public/_routes.json` | Limits Function to `/api/*` (static assets stay free/unlimited) |
| `public/_headers` | CSP, security headers (no inline scripts/styles) |

---

## Critical Parity Constraints (from `docs/PARITY.md`)

1. **Money math** — `big.js` must use `Big.RM = 1` (ROUND_HALF_UP). Python's `Decimal(str(x)).quantize(q, ROUND_HALF_UP)` stringifies the double first. JS `toFixed` uses banker's rounding — **will silently diverge without `big.js` config**.
2. **Two rounding rules** — `profit.ts` uses half-up; lookback diffs use banker's rounding (`round()` in Python). **Do not unify**.
3. **Sort semantics** — `/api/market` uses `(has_value, value)` tuple: `asc` = nulls first, `desc` = nulls last. Stable sort, **no `item_id` tiebreaker** (input order from ranked snapshot breaks ties).
4. **State hash** — covers only `item_id, buy_order_price, sell_offer_price, buy_volume, sell_volume`. Weekly average & best quantities excluded. Case-sensitive.
5. **Item IDs** — 285 `lower_snake_case` from live catalog. Store/send verbatim. `derive_display_name` title-cases for display only.
6. **ETag/304** — `sha256(versionHash:query_string)[:16]`, quoted. `Cache-Control: private, max-age=0, must-revalidate` + `Vary: Cookie` (gated responses).
7. **Version hash** — shape-compatible only (computed from D1 state, not in-memory cache).
8. **Refresh model** — continuous rotation (2 items/min steady, 6 warm-up), not 10-min cache. No `/api/refresh` endpoint (replaced by D1 `enabled` kill switch).

---

## Environment & Secrets

### Worker secrets (never in git, never in `[vars]`)
```
CRAFTERSMC_API_KEY   # upstream credential
SITE_PASSWORD        # shared gate password
SESSION_SECRET       # >= 32 random bytes; rotating logs everyone out
```
Set with: `wrangler secret put <NAME> [--env staging]`

### Local development (`apps/api/.dev.vars` — git-ignored)
```
CRAFTERSMC_API_KEY=
SITE_PASSWORD=
SESSION_SECRET=
REFRESHER_ENABLED=true
```
Copy from `.dev.vars.example` and fill values.

### Staging vs Production
- **Only ONE environment may have `REFRESHER_ENABLED=true` per API key** (shared upstream budget).
- Staging defaults to `REFRESHER_ENABLED=false` and binds to `bz-flip-api-staging` with its own D1.
- Pages preview binds to staging Worker; production Pages binds to production Worker.

---

## Common Gotchas

| Issue | Resolution |
|-------|------------|
| `git` over HTTPS fails (`SEC_E_NO_CREDENTIALS`) | Don't plan around `git clone` here |
| No system Node/npm | Use DSH's bundled Node via `scripts/dev-env.ps1` |
| `wrangler types` fails | `database_id` placeholders in `wrangler.jsonc` block it until Phase 5 (real D1 created) |
| `tarfile.extractall` fails in DSH sandbox | Use manual extract (see `cloudflare-setup.md`) |
| Writes confined to workspace | `~/.dsh` not writable without approval |
| Golden fixtures must be regenerated from Flask | `.venv/Scripts/python.exe scripts/generate_golden_fixtures.py` |

---

## Reference Docs (Read These First)

- `CLOUDFLARE_MIGRATION_PLAN.md` — Full migration plan with phases, gates, and decisions
- `docs/PARITY.md` — Exhaustive Flask behavior audit (the porting contract)
- `docs/API_NOTES.md` — Live catalog findings (casing, item count, response envelopes)
- `cloudflare-setup.md` — Cloudflare skills installation record & environment constraints
- `README.md` — Quickstart for both Flask and Cloudflare apps

---

## Phase Status (as of 2026-10-11)

- ✅ Phase 0: Baseline (tests green, secret scan clean, golden fixtures, casing resolved)
- ✅ Phase 1: Scaffold + pure logic (127 golden tests pass, tsc clean)
- ✅ Phase 2: D1 data layer, auth, read routes (199 total tests pass)
- ✅ Phase 3: Scheduled refresher (warm-up/steady quotas, rolling guard, 429 halt, lease, prune verified)
- 🔄 Phase 4: Pages frontend + proxy (in progress)
- ⏳ Phase 5: Staging deploy (requires `wrangler login`, D1 creation, secrets)
- ⏳ Phase 6: Production cutover
- ⏳ Phase 7: Observability + docs