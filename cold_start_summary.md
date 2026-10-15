# Cold Start Summary — BZ Flip

*Reconstructed from workspace artifacts (`session_summary.md`, `Implementation Plan (initial).md`,
`docs/IMPLEMENTATION_PLAN.md`, and current source) rather than a verbatim chat transcript, because no
transcript was present in the summarizer session. The upstream API section is transcribed from the
supplied CraftersMC endpoint reference for the Bazaar item catalog and item market depth.*

---

## Context

The work concerns **BZ Flip**, a local dashboard for CraftersMC SkyBlock Bazaar flipping data. The user
directed construction of a Flask + SQLite + vanilla-JS application that snapshots bazaar prices,
deduplicates history, and surfaces arbitrage metrics (tax-adjusted net profit, ROI, spread,
budget-capped quantity). The architecture rule the user cares most about: the frontend never touches
the upstream API; every dashboard request is served from in-memory cache plus SQLite history. Session
artifacts live in `C:\Users\jafskf\bz flip`; the repository has only an initial commit, so all later
work is uncommitted.

## User Goals and Reasoning

The user's intent evolved in stages: first get a correct implementation, then learn how to run it, then
diagnose why only ~7 items were tracked, then harden against rate limiting, then extend curation. Each
refinement was driven by observed behavior rather than speculation. A notable reversal: the original
plan specified favorites in browser `localStorage` only and explicitly forbade persisting them in
SQLite; the user later wanted favorites selectable *from the website* and *bumped to the front of the
refresh queue*, which forced server-side persistence. That implies eventual multi-device or hosted use,
consistent with the stated next goal.

## Key Progress and Decisions

- Upstream hard limit measured empirically at roughly **40 requests per 5 minutes**; a stress test
  confirmed 39 concurrent successes followed by 429s.
- Resolution: **sequential pacing at 7.5s per request** (`UPSTREAM_REQUEST_DELAY_SECONDS`), well under
  the ceiling, with 429 responses re-inserted at the front of the queue plus backoff.
- Auth corrected from `Authorization: Bearer` (401) to **`X-API-Key`** (200).
- Added a persisted `favorites` table, `POST/GET /api/favorites`, a catalog autocomplete endpoint,
  star toggles in the UI, and a queue-progress poller showing `X/285 refreshed`.
- Confirmed the ~35-minute full-cycle time for 285 items is acceptable; the catalog is populated from
  live API data only.

## Upstream API Contract (CraftersMC SkyBlock Bazaar)

These two endpoints are the *only* permitted upstream calls. Both require the `X-API-Key` header and
accept `Accept: application/json`. Note the asymmetric path prefixes: the catalog lives under
`/v1/resources/...` while item details do **not**.

### 1. `GET /v1/resources/skyblock/bazaar/items` — Bazaar Item Catalog

- **Full URL:** `https://api.craftersmc.net/v1/resources/skyblock/bazaar/items`
- **Purpose:** returns the full catalog array of every item ID tradeable on the Bazaar.
- **Response (`BazaarItemListReply`):** `success` (boolean, always true on 200) and `items`
  (array of string item IDs).
- **Status codes:** `200` retrieved; `401`/`403` missing or invalid `X-API-Key`; `429` rate limited.
- Backs the app's catalog autocomplete and the item queue; cached under
  `STATIC_METADATA_TTL_SECONDS` (12h) because it is near-static metadata.
- Implemented by `CraftersMCClient.get_bazaar_items()`, which tolerates both a bare array and a
  `{"success": true, "items": [...]}` wrapper.

### 2. `GET /v1/skyblock/bazaar/{itemId}/details` — Item Market Depth

- **Full URL:** `https://api.craftersmc.net/v1/skyblock/bazaar/{itemId}/details`
- **Purpose:** live order book for one item ID — top buy offers, top sell orders, order counts, total
  buy/sell volumes, and 7-day weighted average price.
- **Response (`BazaarItemReply`):** `success`, `itemId`, `buyVolume` (int64, Instant Sell demand),
  `sellVolume` (int64, Instant Buy supply), `weeklyAveragePrice` (double), `buyTopEntries`
  (highest price first), and `sellTopEntries` (lowest price first). Each entry is
  `{ price: number, quantity: integer, orderCount: integer }`.
- **Status codes:** `200` retrieved; `401`/`403` auth; `400` invalid item ID format; `404` item not
  populated in the Bazaar database.
- This is the per-item call that must obey the **7.5s sequential pacing**; `404` means "not populated
  yet" rather than a hard failure, and `400` should not be retried.
- Implemented by `CraftersMCClient.get_bazaar_item_details()`, which validates `success` before
  returning.

### Item ID casing — open discrepancy worth resolving

The catalog response example uses **lowercase snake_case** IDs (`enchanted_diamond`,
`super_compactor_3000`, `mite_gel`), and the details path examples match that casing. The project's
own notes and UI examples sometimes use uppercase (`ENCHANTED_DIAMOND`). Because `favorites.item_id` is
the primary key and IDs are passed verbatim into the URL path, the app should **store and send IDs
exactly as the catalog returns them** and never upper/lower-case them for comparison. If live catalog
data returns a different casing than expected, the autocomplete, favorites join, and detail fetches
would silently miss. Confirm against a real `200` catalog response before the hosting work.

## Open Threads and Next Actions

- **Resolve the item ID casing question** raised in the API section above against a real `200` catalog
  response before any hosting work, so the favorites join and detail fetches cannot silently miss.
- Verify the previously failing `test_api_favorites_and_catalog`; `refresher.get_catalog_items()` now
  exists, but the suite has not been re-run.
- **Prepare the app for online hosting** — the localhost-only binding, `.env` secret handling,
  background refresher model, and SQLite path assumptions all need review for a hosted deployment.
- Consider committing the accumulated work; only `init` exists in git.

## Hard Constraints to Preserve

1. No direct upstream calls from the frontend — cache only.
2. Auth header is `X-API-Key`, not `Authorization: Bearer`.
3. Rate limit ~40 req / 5 min — never fan out concurrently.
4. 7.5s between requests is the safe pacing cadence.
5. Favorites are SQLite-persisted and bumped to the front of `_active_queue`.
6. `BazaarRefresher` mutates `_active_queue` only under `_queue_lock`.

## Continuation Guidance

Treat `session_summary.md` as the durable handoff and this file as the cold-start overview.
