# CraftersMC SkyBlock Bazaar API Notes

> **Phase 0 update (2026-10-11): the two endpoints below were exercised once
> against the live API and their real behaviour is recorded in §"Live-verified
> findings" at the end of this file.** Several statements in the earlier
> sections are corrected there — in particular the catalog's response envelope
> and the item-ID casing. Raw captures live in `docs/catalog_ground_truth.json`
> and `fixtures/live-item-details.json`; the parity audit is `docs/PARITY.md`.

## Base URL
- **Production Base URL**: `https://api.craftersmc.net`

## Documented Endpoints (Authoritative)
1. **GET `/v1/resources/skyblock/bazaar/items`**
   - Returns a JSON array of valid Bazaar item ID strings (e.g. `["ENCHANTED_DIAMOND", "SUPER_COMPACTOR_3000"]`).
   - Does not provide human-readable display names; names are derived in presentation layer.

2. **GET `/v1/skyblock/bazaar/{itemId}/details`**
   - Returns a `BazaarItemReply` JSON object:
     - `success` (boolean): must be validated.
     - `itemId` (string): item identifier.
     - `buyTopEntries` (array of `TopEntry`): `[{ price, quantity, orderCount }]`.
     - `sellTopEntries` (array of `TopEntry`): `[{ price, quantity, orderCount }]`.
     - `buyVolume` (integer): volume metric.
     - `sellVolume` (integer): volume metric.
     - `weeklyAveragePrice` (float): weekly average benchmark.

## Documented Status & Error Responses
- `400`: Invalid item ID or bad request parameter.
- `403`: Missing required API scope or key invalid.
- `404`: Bazaar data not populated yet for item.
- `429`: Upstream rate limit exceeded (handled with exponential backoff and Retry-After).
- `503`: Service temporarily unavailable.

## Architectural Constraints & Implementation Decisions
- **No Documented Bulk Endpoint**: The API does not expose a single bulk details endpoint. The application performs a bounded concurrent fan-out across item IDs during each 10-minute refresh cycle.
- **Frontend Isolation**: Frontend clients never query CraftersMC directly. All dashboard requests are answered from local in-memory cache and SQLite history.
- **Order-Book Best Price Selection**:
  - Highest buy bid: `MAX(buyTopEntries[].price)`
  - Lowest sell ask: `MIN(sellTopEntries[].price)`
  - Do not assume index 0 is pre-sorted.
- **Tax Interpretation**: 1% (`0.01`) tax modeled on sell proceeds: `profit_per_flip = sell_offer_price * 0.99 - buy_order_price`.
- **Volume Semantics & Profit/Hour**: Because `buyVolume` and `sellVolume` do not specify a time window or traded vs order-book depth, `profit_per_hour` is null/unavailable by default and marked heuristic if enabled.

---

# Live-verified findings (Phase 0, 2026-10-11)

Two live calls were made with the existing `X-API-Key` credential: one catalog
fetch and three item-details fetches (`enchanted_diamond`, `wheat`, `mite_gel`).
Full outputs: `docs/catalog_ground_truth.json`, `fixtures/live-item-details.json`.

## 1. Catalog envelope — corrected

The documented "JSON array" is **not** what the live endpoint returns. The real
response is an **object**:

```json
{ "success": true, "items": ["mite_gel", "enchanted_sugar", "..."] }
```

`success` was `true`. `CraftersMCClient.get_bazaar_items()` already tolerates
this (`{"success": true, "items": [...]}`), so no code change is needed — but the
bare-array branch is dead code in practice.

## 2. Item-ID casing — resolved (was an open question)

The catalog returned **285 items, all `lower_snake`**:

| Check | Result |
|---|---|
| Item count | **285** (285 unique, 0 duplicates) |
| All-lowercase snake_case | **285 / 285** |
| Uppercase IDs present | **0** |
| `enchanted_diamond` present | yes |
| `ENCHANTED_DIAMOND` present | **no** |

This closes the casing discrepancy flagged in `cold_start_summary.md`. The
uppercase IDs used in `fixtures/bazaar-items.mock.json`,
`fixtures/bazaar-item-details.mock.json`, and `tests/` are **not real IDs**;
they are pre-hosting logic fixtures. Because the production code never
upper/lower-cases an ID (see `docs/PARITY.md` §7), the app works with the real
lowercase IDs unchanged — but the hosted fixtures and tests should use real IDs.

The first 20 catalog IDs, verbatim and in upstream order:

```
mite_gel, enchanted_sugar, enchanted_raw_duck, cactus, enchanted_packed_ice,
acacia_log, dark_oak_log, magma_cream, cocoa_beans, lapis_lazuli,
enchanted_leather, enchanted_sugar_cane, enchanted_duck_egg, enchanted_pumpkin,
bamboo, bone, enchanted_coal, enchanted_beetroot, enchanted_magma_cream,
enchanted_red_mushroom_block
```

Note the catalog order is **not** sorted; the app sorts it itself for the
autocomplete (`/api/items/catalog` returns `item_id` ascending).

## 3. Details response — confirmed as documented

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

- `success` was `true` and `itemId` echoed the requested lowercase ID exactly.
- **Order-book ordering confirmed** on all three samples: `buyTopEntries`
  descending by price, `sellTopEntries` ascending by price. The adapter's
  `max`/`min` approach is therefore equivalent today, and remains the safer
  choice if upstream ordering ever changes.
- **Prices are full-precision doubles** (`1255.2999999999952`, `0.8`, `3.4`).
  This is why the port must keep Python's `Decimal(str(x))` + `ROUND_HALF_UP`
  semantics rather than drifting to binary-float or `toFixed` rounding —
  see `docs/PARITY.md` §5.
- `buyVolume` 51924 / `sellVolume` 24978 for `enchanted_diamond`: both are
  order-book depth figures with no documented time basis, which is why
  `profitPerHour` stays unavailable.

## 4. Headers observed

| Header | Catalog | Details |
|---|---|---|
| `Content-Type` | `application/json` | `application/json` |
| `ETag` | **absent** | not checked (single fetch) |
| `Last-Modified` | **absent** | not checked |

The conditional-request path in the Python client is opportunistic only;
correctness must never depend on those headers being present. The hosted port
must not add a dependency on them either.

## 5. Request budget consumed

Four upstream requests total (1 catalog + 3 details) against the observed
~40-per-5-minute ceiling. The local Flask refresher was not running during the
capture, and no other environment was using the key — the "only one environment
may have the refresher enabled per API key" rule (plan §3.8) was satisfied.

