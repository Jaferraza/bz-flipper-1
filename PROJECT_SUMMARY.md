# Context: BZ Flip (CraftersMC Bazaar Arbitrage Tracker)

## 1. What It Is
Arbitrage dashboard for CraftersMC SkyBlock Bazaar. Finds flips between Buy Orders (bids) and Sell Offers (asks).
- `app/`: Legacy Flask + SQLite local server.
- `apps/`: Cloudflare target (Worker backend + Pages static frontend).

## 2. Target Architecture
```
Browser -> Pages (bz-flip-web on *.pages.dev)
            ├─ Static UI: index.html, app.js, styles.css, vendor/chart.umd.min.js
            └─ Proxy Function: functions/api/[[path]].ts
                 │ (Internal Service Binding "BACKEND")
                 ▼
Worker (bz-flip-api, workers_dev=false, no public URL)
  ├─ fetch(): Gate password + handle /api/* reads + POST /api/favorites
  ├─ scheduled(): 1-min cron -> Refresh tick
  ├─ D1 Database: items, history, favorites, catalog, logs, lockouts
  └─ Upstream API (api.craftersmc.net): Called ONLY from scheduled cron tick
```

## 3. Core Business & Numeric Invariants
- Upstream safety: Browser and Pages never call CraftersMC. Only Worker cron tick calls upstream. Concurrency 1.
- Continuous rotation: 1-min cron. Fetches 2 items/min (steady) or 6 items/min (warm-up). Prioritizes favorites + least-recently attempted.
- Rolling guard: Max 38 requests per 300s window. 429 halts tick, sets exponential backoff.
- Math parity:
  - `big.js` set `Big.RM = 1` (`ROUND_HALF_UP`).
  - Tax: 1.0% on Sell Offer proceeds (`tax = sellOfferPrice * 0.01`).
  - Net Profit: `sellOfferPrice - buyOrderPrice - tax`.
  - Lookback diffs: Banker's rounding (`round()` parity).
- Item IDs: Verbatim `lower_snake_case` (e.g. `enchanted_diamond`), case-sensitive.
- Sort: `/api/market` sorts nulls first on `asc`, nulls last on `desc`.

## 4. Auth & Security Model
- Password gate: Single password (`SITE_PASSWORD`), checked with constant-time byte comparison (`constantTimeEqual`).
- Session cookie: `bz_session=<exp>.<HMAC-SHA256(derived_key, exp)>`. Key derived from `SESSION_SECRET` + `SITE_PASSWORD`.
- Brute-force lockout: Rate-limited per IP (5 failures / 15 min lock) + global window. Returns HTTP 429.
- Quota shield: Unauthenticated requests return HTTP 401 without D1 query.
- CSP: `default-src 'self'`. Zero inline scripts/styles. DOM `textContent` rendering only (no `innerHTML`).

## 5. API Endpoints
- `POST /api/login` (`{"password": "..."}`) -> Set session cookie
- `POST /api/logout` -> Clear cookie
- `GET /api/session` -> `{ "authenticated": boolean }`
- `GET /api/market` -> Ranked flip items (search, sort, budget_cap, lookback, ETag/304)
- `GET /api/items/{item_id}` -> Detail metrics + history
- `GET /api/history/{item_id}?window=24h` -> History series
- `GET /api/items/catalog` -> Catalog items + timestamps
- `GET /api/favorites` -> Favorite item IDs
- `POST /api/favorites` -> Add/remove favorite (bumps to queue front)
- `GET /api/status` -> Telemetry: rotation mode, cycle estimate, rate-limit status

## 6. Directory Layout
```
bz flip/
├── apps/
│   ├── api/                  # Cloudflare Worker backend
│   │   ├── src/
│   │   │   ├── index.ts      # fetch & scheduled entries
│   │   │   ├── auth.ts       # Password gate & HMAC session
│   │   │   ├── routes.ts     # Hand-rolled router + ETag
│   │   │   ├── services.ts   # Market & history D1 queries
│   │   │   ├── store.ts      # D1 storage helpers & batch writes
│   │   │   ├── refresher.ts  # Scheduled cron rotation & rolling guard
│   │   │   ├── api-client.ts # Upstream HTTP client
│   │   │   ├── bazaar-adapter.ts # CraftersMC response adapter
│   │   │   ├── profit.ts     # Half-up money math (big.js)
│   │   │   └── config.ts     # Env validation & limits
│   │   ├── migrations/       # 0001_init.sql (D1 schema)
│   │   └── wrangler.jsonc    # Worker config & cron triggers
│   └── web/                  # Cloudflare Pages frontend
│       ├── public/
│       │   ├── index.html    # Static shell + login overlay
│       │   ├── app.js        # Vanilla JS dashboard + Chart.js
│       │   ├── styles.css    # Dark/light theme
│       │   ├── _headers      # CSP & security headers
│       │   ├── _routes.json  # Restricts Functions to /api/*
│       │   └── vendor/       # Offline Chart.js bundle
│       └── functions/api/[[path]].ts # Service binding proxy to Worker
├── app/                      # Legacy Flask app
└── scripts/                  # dev-env.ps1 & fixtures generator
```

## 7. State of Codebase
- Tests: 199/199 pass (142 Node logic + 57 Worker integration).
- Typecheck: Clean (`tsc --noEmit`).
- Workspaces: `pnpm`. Node runtime via `scripts/dev-env.ps1`.
- Active branches: `main` and `new` at commit `5388e32`.

## 8. Requirements for Any New Deployment Target
1. Secrets:
   - `CRAFTERSMC_API_KEY`: Secret API token.
   - `SITE_PASSWORD`: Shared password.
   - `SESSION_SECRET`: >= 32 random chars for HMAC.
2. Cron trigger: 1-minute recurring scheduled worker.
3. Database: SQLite/D1 with tables: `catalog`, `item_state`, `item_history`, `favorites`, `upstream_log`, `login_failures`, `refresher_meta`.
4. Network rule: Public requests gate-checked before data access. Upstream API never exposed to public clients.
