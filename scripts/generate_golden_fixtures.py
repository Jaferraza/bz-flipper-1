#!/usr/bin/env python3
"""Phase 0 task: generate golden fixtures from the *current* Flask code.

These fixtures are the parity oracle for the TypeScript port: Phase 1 must
produce byte-identical values for every case in `fixtures/golden/`.

Everything is derived by calling the real Flask modules, never by hand-writing
expected values, so the goldens cannot drift from the implementation they
describe. Timestamps are injected so the output is deterministic.

Usage:
    python scripts/generate_golden_fixtures.py
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.bazaar_adapter import (  # noqa: E402
    adapt_bazaar_item,
    compute_state_hash,
    derive_display_name,
    extract_best_order_book,
)
from app.cache import MarketCache  # noqa: E402
from app.config import Config  # noqa: E402
from app.db import Database  # noqa: E402
from app.models import BazaarItemState  # noqa: E402
from app.profit import compute_metrics, is_good_buy_suggestion, rank_items  # noqa: E402
from app.services import DashboardService  # noqa: E402

OUT = ROOT / "fixtures" / "golden"
# Fixed clock so lastUpdated / generatedAt are stable across runs.
FIXED_FETCH_TIME = datetime(2026, 10, 11, 12, 0, 0, tzinfo=timezone.utc)
FIXED_CAPTURED_AT = int(FIXED_FETCH_TIME.timestamp())


class _FrozenDateTime(datetime):
    """`datetime` whose now()/utcnow() return FIXED_FETCH_TIME."""

    @classmethod
    def now(cls, tz=None):  # noqa: D102
        return FIXED_FETCH_TIME if tz is not None else FIXED_FETCH_TIME.replace(tzinfo=None)

    @classmethod
    def utcnow(cls):  # noqa: D102
        return FIXED_FETCH_TIME.replace(tzinfo=None)


def dump(name: str, payload: object) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / name
    path.write_text(json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    print(f"  wrote {path.relative_to(ROOT)} ({path.stat().st_size:,} bytes)")


def metrics_tuple(buy, sell, tax_rate=0.01, bbq=None, bsq=None, bv=None, sv=None,
                  heuristic=False, window=1.0):
    spread, tax, profit, roi, pph, qty, budget = compute_metrics(
        buy_order_price=buy,
        sell_offer_price=sell,
        tax_rate=tax_rate,
        best_buy_quantity=bbq,
        best_sell_quantity=bsq,
        buy_volume=bv,
        sell_volume=sv,
        enable_heuristic_profit_per_hour=heuristic,
        heuristic_volume_window_hours=window,
    )
    return {
        "spread": spread,
        "taxAmount": tax,
        "profitPerFlip": profit,
        "roiPercent": roi,
        "profitPerHour": pph,
        "candidateQuantity": qty,
        "requiredBudget": budget,
    }


# --------------------------------------------------------------------------
# 1. derive_display_name
# --------------------------------------------------------------------------
def golden_display_names() -> None:
    cases = [
        "ENCHANTED_DIAMOND",
        "enchanted_diamond",
        "super_compactor_3000",
        "SUPER_COMPACTOR_3000",
        "mite_gel",
        "wheat",
        "a",
        "",
        "_leading",
        "trailing_",
        "double__underscore",
        "mixed_CaSe_item",
        "already Spaced Name",
        "with-hyphen",
        "123_numeric_first",
    ]
    dump("display_names.json", {
        "source": "app.bazaar_adapter.derive_display_name",
        "cases": [{"input": c, "output": derive_display_name(c)} for c in cases],
    })


# --------------------------------------------------------------------------
# 2. extract_best_order_book
# --------------------------------------------------------------------------
def golden_order_book() -> None:
    cases = [
        {
            "name": "max-buy-min-sell-not-index-0",
            "buyTopEntries": [
                {"price": 1200.0, "quantity": 32, "orderCount": 2},
                {"price": 1250.0, "quantity": 64, "orderCount": 5},
            ],
            "sellTopEntries": [
                {"price": 1500.0, "quantity": 100, "orderCount": 3},
                {"price": 1450.0, "quantity": 128, "orderCount": 6},
            ],
        },
        {
            "name": "single-entry-each",
            "buyTopEntries": [{"price": 500.0, "quantity": 100}],
            "sellTopEntries": [{"price": 600.0, "quantity": 80}],
        },
        {
            "name": "empty-buy-side",
            "buyTopEntries": [],
            "sellTopEntries": [{"price": 10.0, "quantity": 5}],
        },
        {
            "name": "both-sides-empty",
            "buyTopEntries": [],
            "sellTopEntries": [],
        },
        {
            "name": "entry-without-price-key",
            "buyTopEntries": [{"quantity": 5}, {"price": 42.0, "quantity": 7}],
            "sellTopEntries": [{"orderCount": 1}, {"price": 88.5, "quantity": 9}],
        },
        {
            "name": "null-price-filtered",
            "buyTopEntries": [{"price": None, "quantity": 3}, {"price": 77.0, "quantity": 4}],
            "sellTopEntries": [{"price": None, "quantity": 3}, {"price": 99.0, "quantity": 4}],
        },
        {
            "name": "quantity-missing-or-null",
            "buyTopEntries": [{"price": 20.0}],
            "sellTopEntries": [{"price": 30.0, "quantity": None}],
        },
        {
            "name": "zero-prices",
            "buyTopEntries": [{"price": 0.0, "quantity": 10}],
            "sellTopEntries": [{"price": 0.0, "quantity": 10}],
        },
        {
            "name": "negative-buy-price",
            "buyTopEntries": [{"price": -5.0, "quantity": 10}],
            "sellTopEntries": [{"price": 10.0, "quantity": 10}],
        },
        {
            "name": "int-prices",
            "buyTopEntries": [{"price": 10, "quantity": 2}],
            "sellTopEntries": [{"price": 15, "quantity": 3}],
        },
    ]
    results = []
    for case in cases:
        buy_price, buy_qty, sell_price, sell_qty = extract_best_order_book(
            case["buyTopEntries"], case["sellTopEntries"]
        )
        results.append({
            "name": case["name"],
            "buyTopEntries": case["buyTopEntries"],
            "sellTopEntries": case["sellTopEntries"],
            "expected": {
                "bestBuyPrice": buy_price,
                "bestBuyQuantity": buy_qty,
                "bestSellPrice": sell_price,
                "bestSellQuantity": sell_qty,
            },
        })
    dump("order_book.json", {
        "source": "app.bazaar_adapter.extract_best_order_book",
        "cases": results,
    })


# --------------------------------------------------------------------------
# 3. profit / rounding
# --------------------------------------------------------------------------
def golden_profit() -> None:
    cases = [
        {"name": "standard", "buy": 100.0, "sell": 120.0, "bbq": 50, "bsq": 40,
         "bv": 1000, "sv": 800},
        {"name": "missing-sell", "buy": 100.0, "sell": None},
        {"name": "missing-buy", "buy": None, "sell": 100.0},
        {"name": "both-missing", "buy": None, "sell": None},
        {"name": "zero-buy", "buy": 0.0, "sell": 50.0},
        {"name": "zero-sell", "buy": 50.0, "sell": 0.0},
        {"name": "negative-buy", "buy": -10.0, "sell": 50.0},
        {"name": "loss", "buy": 100.0, "sell": 90.0},
        # ROUND_HALF_UP at the third decimal is the behaviour most likely to
        # diverge in a naive JS port (JS toFixed uses round-half-to-even).
        {"name": "half-up-2.675", "buy": 1.0, "sell": 3.675},
        {"name": "half-up-1.005", "buy": 0.5, "sell": 1.505},
        {"name": "half-up-0.125", "buy": 0.0, "sell": 0.125},
        {"name": "half-up-neg-2.675", "buy": 3.675, "sell": 1.0},
        {"name": "repeating-third", "buy": 3.0, "sell": 10.0},
        {"name": "tiny-values", "buy": 0.001, "sell": 0.003},
        {"name": "large-values", "buy": 12345678.9, "sell": 12345679.99},
        {"name": "float-artifact", "buy": 0.1, "sell": 0.30000000000000004},
        {"name": "int-inputs", "buy": 100, "sell": 120},
        {"name": "qty-only-buy", "buy": 100.0, "sell": 120.0, "bbq": 25},
        {"name": "qty-zero-disables", "buy": 100.0, "sell": 120.0, "bbq": 0, "bsq": 0},
        {"name": "qty-negative-disables", "buy": 100.0, "sell": 120.0, "bbq": -5, "bsq": 10},
        {"name": "heuristic-on", "buy": 100.0, "sell": 120.0, "bv": 500, "sv": 200,
         "heuristic": True, "window": 1.0},
        {"name": "heuristic-window-2h", "buy": 100.0, "sell": 120.0, "bv": 500, "sv": 200,
         "heuristic": True, "window": 2.0},
        {"name": "heuristic-zero-window", "buy": 100.0, "sell": 120.0, "bv": 500, "sv": 200,
         "heuristic": True, "window": 0.0},
        {"name": "heuristic-missing-volumes", "buy": 100.0, "sell": 120.0,
         "heuristic": True, "window": 1.0},
        {"name": "tax-0", "buy": 100.0, "sell": 120.0, "tax_rate": 0.0},
        {"name": "tax-0.05", "buy": 100.0, "sell": 120.0, "tax_rate": 0.05},
        {"name": "tax-0.0125", "buy": 100.0, "sell": 120.0, "tax_rate": 0.0125},
    ]
    results = []
    for case in cases:
        results.append({
            "name": case["name"],
            "input": {
                "buyOrderPrice": case.get("buy"),
                "sellOfferPrice": case.get("sell"),
                "taxRate": case.get("tax_rate", 0.01),
                "bestBuyQuantity": case.get("bbq"),
                "bestSellQuantity": case.get("bsq"),
                "buyVolume": case.get("bv"),
                "sellVolume": case.get("sv"),
                "enableHeuristicProfitPerHour": case.get("heuristic", False),
                "heuristicVolumeWindowHours": case.get("window", 1.0),
            },
            "expected": metrics_tuple(
                case.get("buy"), case.get("sell"),
                tax_rate=case.get("tax_rate", 0.01),
                bbq=case.get("bbq"), bsq=case.get("bsq"),
                bv=case.get("bv"), sv=case.get("sv"),
                heuristic=case.get("heuristic", False),
                window=case.get("window", 1.0),
            ),
        })
    dump("profit.json", {
        "source": "app.profit.compute_metrics",
        "roundingMode": "decimal.ROUND_HALF_UP, 2 places",
        "cases": results,
    })


# --------------------------------------------------------------------------
# 4. adapt_bazaar_item over the mock + live corpora
# --------------------------------------------------------------------------
def adapt_corpus(name: str, payloads: list[dict], tax_rate: float = 0.01) -> None:
    results = []
    for payload in payloads:
        adapted = adapt_bazaar_item(
            payload=payload,
            tax_rate=tax_rate,
            enable_heuristic_profit_per_hour=False,
            heuristic_volume_window_hours=1.0,
            fetch_time=FIXED_FETCH_TIME,
        )
        results.append({"input": payload, "expected": adapted.to_dict()})
    dump(f"{name}.json", {
        "source": "app.bazaar_adapter.adapt_bazaar_item",
        "fetchedAt": FIXED_FETCH_TIME.isoformat(),
        "taxRate": tax_rate,
        "cases": results,
    })


# --------------------------------------------------------------------------
# 5. state hash
# --------------------------------------------------------------------------
def golden_state_hash() -> None:
    cases = [
        {"item_id": "enchanted_diamond", "buy": 1255.3, "sell": 1314.6, "bv": 51924, "sv": 24978},
        {"item_id": "ENCHANTED_DIAMOND", "buy": 1255.3, "sell": 1314.6, "bv": 51924, "sv": 24978},
        {"item_id": "wheat", "buy": None, "sell": 3.4, "bv": None, "sv": 5955},
        {"item_id": "wheat", "buy": 0.8, "sell": None, "bv": 42230, "sv": None},
        {"item_id": "", "buy": 0.0, "sell": 0.0, "bv": 0, "sv": 0},
        {"item_id": "x", "buy": 1.0, "sell": 2.0, "bv": 1, "sv": 2},
    ]
    dump("state_hash.json", {
        "source": "app.bazaar_adapter.compute_state_hash",
        "note": "json.dumps(sort_keys=True) then sha256 hex; None -> null",
        "cases": [
            {
                "input": c,
                "expected": compute_state_hash(
                    item_id=c["item_id"], buy_order_price=c["buy"],
                    sell_offer_price=c["sell"], buy_volume=c["bv"], sell_volume=c["sv"],
                ),
            }
            for c in cases
        ],
    })


# --------------------------------------------------------------------------
# 6. is_good_buy_suggestion + rank_items
# --------------------------------------------------------------------------
def golden_filter_and_rank() -> None:
    def state(**kw) -> BazaarItemState:
        base = dict(item_id="X", display_name="X", buy_order_price=None,
                    sell_offer_price=None)
        base.update(kw)
        return BazaarItemState(**base)

    items = [
        state(item_id="profitable", display_name="Profitable",
              buy_order_price=100.0, sell_offer_price=150.0,
              profit_per_flip=48.5, buy_volume=500, sell_volume=500,
              required_budget=2000.0),
        state(item_id="unprofitable", display_name="Unprofitable",
              buy_order_price=10.0, sell_offer_price=10.0,
              profit_per_flip=-0.1, buy_volume=100, sell_volume=100),
        state(item_id="no_buy", display_name="No Buy",
              buy_order_price=None, sell_offer_price=50.0,
              profit_per_flip=10.0, buy_volume=100, sell_volume=100),
        state(item_id="zero_profit", display_name="Zero Profit",
              buy_order_price=10.0, sell_offer_price=10.0,
              profit_per_flip=0.0, buy_volume=100, sell_volume=100),
        state(item_id="no_budget", display_name="No Budget",
              buy_order_price=10.0, sell_offer_price=20.0,
              profit_per_flip=9.0, buy_volume=1, sell_volume=1,
              required_budget=None),
    ]

    filter_cases = [
        {"name": "no-thresholds"},
        {"name": "min-profit-50", "min_profit": 50.0},
        {"name": "min-profit-40", "min_profit": 40.0},
        {"name": "min-volume-1000", "min_volume": 1000},
        {"name": "min-volume-200", "min_volume": 200},
        {"name": "budget-1500", "budget_cap": 1500.0},
        {"name": "budget-2500", "budget_cap": 2500.0},
        {"name": "combined", "min_profit": 5.0, "min_volume": 10, "budget_cap": 5000.0},
    ]

    rank_items_list = [
        state(item_id="B", display_name="B", buy_order_price=1.0, sell_offer_price=2.0,
              profit_per_flip=28.7, roi_percent=28.7, sell_volume=300),
        state(item_id="A", display_name="A", buy_order_price=1.0, sell_offer_price=2.0,
              profit_per_flip=8.9, roi_percent=8.9, sell_volume=500),
        state(item_id="C", display_name="C", buy_order_price=1.0, sell_offer_price=1.0,
              profit_per_flip=-1.0, roi_percent=-1.0, sell_volume=100),
        state(item_id="D", display_name="D", buy_order_price=1.0, sell_offer_price=2.0,
              profit_per_flip=None, roi_percent=None, sell_volume=None),
        state(item_id="E", display_name="E", buy_order_price=1.0, sell_offer_price=2.0,
              profit_per_flip=10.0, roi_percent=10.0, sell_volume=None),
        state(item_id="F", display_name="F", buy_order_price=1.0, sell_offer_price=2.0,
              profit_per_flip=10.0, roi_percent=10.0, sell_volume=999),
    ]

    dump("filter_and_rank.json", {
        "filterSource": "app.profit.is_good_buy_suggestion",
        "rankSource": "app.profit.rank_items",
        "items": [i.to_dict() for i in items],
        "filterCases": [
            {
                "name": c["name"],
                "thresholds": {
                    "minProfit": c.get("min_profit"),
                    "minVolume": c.get("min_volume"),
                    "budgetCap": c.get("budget_cap"),
                },
                "expectedAccepted": [
                    i.item_id for i in items
                    if is_good_buy_suggestion(
                        i, min_profit=c.get("min_profit"),
                        min_volume=c.get("min_volume"),
                        budget_cap=c.get("budget_cap"),
                    )
                ],
            }
            for c in filter_cases
        ],
        "rankInput": [i.to_dict() for i in rank_items_list],
        "rankExpectedOrder": [i.item_id for i in rank_items(rank_items_list)],
    })


# --------------------------------------------------------------------------
# 7. DashboardService: /api/market and /api/item detail, against the mock set
# --------------------------------------------------------------------------
def golden_market(tmp_root: Path) -> None:
    details_map = json.loads(
        (ROOT / "fixtures" / "bazaar-item-details.mock.json").read_text(encoding="utf-8")
    )
    db = Database(str(tmp_root / "golden.db"))
    cache = MarketCache(ttl_seconds=600)

    # Clocks that would otherwise leak into the captured payload and make the
    # goldens un-reproducible:
    #   * MarketCache stamps generatedAt/lastRefreshAt/nextRefreshAt (and folds
    #     lastRefreshAt into versionHash) at publish time;
    #   * DashboardService computes its lookback boundary from time.time();
    #   * Database.get_history / get_snapshot_at_or_before window on time.time();
    #   * Database.record_item_state stamps items.updated_at from datetime.now().
    # Freeze every one of them for the whole capture.
    bound = int(FIXED_FETCH_TIME.timestamp())
    frozen_int = lambda: bound  # noqa: E731

    with patch("app.cache.datetime", _FrozenDateTime), \
            patch("app.db.datetime", _FrozenDateTime), \
            patch("app.services.time.time", frozen_int), \
            patch("app.db.time.time", frozen_int):
        states: dict[str, BazaarItemState] = {}
        for item_id, payload in details_map.items():
            adapted = adapt_bazaar_item(payload=payload, fetch_time=FIXED_FETCH_TIME)
            states[item_id] = adapted
            db.record_item_state(adapted, captured_at=FIXED_CAPTURED_AT)

        cache.publish_cycle_results(states, refresh_succeeded=True)
        service = DashboardService(cache=cache, db=db)
        _generate_market_payloads(service, details_map)


def _generate_market_payloads(
    service: DashboardService, details_map: dict[str, object]
) -> None:
    queries = [
        {"search": None, "sort_by": "profit", "sort_dir": "desc"},
        {"search": "diamond", "sort_by": "profit", "sort_dir": "desc"},
        {"search": "DIAMOND", "sort_by": "profit", "sort_dir": "desc"},
        {"search": "  iron  ", "sort_by": "profit", "sort_dir": "desc"},
        {"search": None, "sort_by": "roi", "sort_dir": "asc"},
        {"search": None, "sort_by": "spread", "sort_dir": "desc"},
        {"search": None, "sort_by": "sell_price", "sort_dir": "desc"},
        {"search": None, "sort_by": "buy_price", "sort_dir": "asc"},
        {"search": None, "sort_by": "volume", "sort_dir": "desc"},
        {"search": None, "sort_by": "name", "sort_dir": "asc"},
        {"search": None, "sort_by": "profit_per_hour", "sort_dir": "desc"},
        {"search": None, "sort_by": "unknown_field", "sort_dir": "desc"},
        {"search": None, "sort_by": "profit", "sort_dir": "DESC"},
        {"search": None, "sort_by": "profit", "sort_dir": "desc", "min_profit": 100.0},
        {"search": None, "sort_by": "profit", "sort_dir": "desc", "min_volume": 1000},
        {"search": None, "sort_by": "profit", "sort_dir": "desc", "budget_cap": 100000.0},
        {"search": None, "favorites": ["ENCHANTED_IRON"], "favorites_only": True},
        {"search": None, "favorites": ["ENCHANTED_IRON", "UNPROFITABLE_ITEM"]},
        {"search": None, "lookback_window": "last"},
        {"search": None, "lookback_window": "24h"},
        {"search": None, "lookback_window": "bogus"},
        {"search": "nonexistent_item_xyz"},
    ]

    markets = []
    for query in queries:
        data = service.get_market_data(
            search=query.get("search"),
            sort_by=query.get("sort_by", "profit"),
            sort_dir=query.get("sort_dir", "desc"),
            min_profit=query.get("min_profit"),
            min_volume=query.get("min_volume"),
            budget_cap=query.get("budget_cap"),
            favorites=query.get("favorites"),
            favorites_only=query.get("favorites_only", False),
            lookback_window=query.get("lookback_window", "1h"),
        )
        markets.append({"query": query, "expected": data})

    details = []
    for item_id in details_map:
        details.append({
            "itemId": item_id,
            "expected": service.get_item_detail(item_id),
        })
    details.append({"itemId": "NON_EXISTENT", "expected": service.get_item_detail("NON_EXISTENT")})

    histories = []
    for item_id in details_map:
        for window in ("last", "1h", "24h", "7d", "bogus"):
            histories.append({
                "itemId": item_id,
                "window": window,
                "expected": service.get_history_series(item_id, window=window),
            })

    dump("market.json", {
        "source": "app.services.DashboardService.get_market_data",
        "seed": "fixtures/bazaar-item-details.mock.json via adapt_bazaar_item",
        "fetchedAt": FIXED_FETCH_TIME.isoformat(),
        "capturedAt": FIXED_CAPTURED_AT,
        "queries": markets,
    })
    dump("item_detail.json", {
        "source": "app.services.DashboardService.get_item_detail",
        "cases": details,
    })
    dump("history_series.json", {
        "source": "app.services.DashboardService.get_history_series",
        "cases": histories,
    })


# --------------------------------------------------------------------------
# 8. Live-derived goldens (real upstream payloads captured in Phase 0)
# --------------------------------------------------------------------------
def golden_live() -> None:
    live_path = ROOT / "fixtures" / "live-item-details.json"
    if not live_path.exists():
        print("  skipped live goldens (fixtures/live-item-details.json absent)")
        return
    live = json.loads(live_path.read_text(encoding="utf-8"))
    payloads = []
    for item_id, record in live["responses"].items():
        payload = record.get("payload")
        if isinstance(payload, dict):
            payloads.append(payload)
    if payloads:
        adapt_corpus("adapt_live", payloads)


def main() -> int:
    tmp_root = ROOT / ".tmp" / "golden-gen"
    tmp_root.mkdir(parents=True, exist_ok=True)

    print("generating golden fixtures from the Flask implementation")
    golden_display_names()
    golden_order_book()
    golden_profit()
    golden_state_hash()
    golden_filter_and_rank()
    mock_payloads = list(
        json.loads((ROOT / "fixtures" / "bazaar-item-details.mock.json").read_text("utf-8")).values()
    )
    adapt_corpus("adapt_mock", mock_payloads)
    golden_live()
    golden_market(tmp_root)

    # Synthetic edge cases the mock set does not cover.
    edge_payloads = [
        {"success": True, "itemId": "missing_both_sides", "buyTopEntries": [],
         "sellTopEntries": [], "buyVolume": 10, "sellVolume": 20,
         "weeklyAveragePrice": None},
        {"success": True, "itemId": "zero_buy_price",
         "buyTopEntries": [{"price": 0.0, "quantity": 5}],
         "sellTopEntries": [{"price": 100.0, "quantity": 5}],
         "buyVolume": 1, "sellVolume": 1, "weeklyAveragePrice": 50.0},
        {"success": True, "itemId": "no_volumes", "buyTopEntries": [{"price": 5.0}],
         "sellTopEntries": [{"price": 9.0}]},
        {"success": True, "itemId": "null_quantities",
         "buyTopEntries": [{"price": 5.0, "quantity": None}],
         "sellTopEntries": [{"price": 9.0, "quantity": None}]},
        {"success": True, "itemId": "string_numbers",
         "buyTopEntries": [{"price": "5.5", "quantity": "3"}],
         "sellTopEntries": [{"price": "9.5", "quantity": "4"}],
         "buyVolume": "10", "sellVolume": "20", "weeklyAveragePrice": "7.5"},
        {"success": True, "itemId": "extra_unknown_fields",
         "buyTopEntries": [{"price": 1.0, "quantity": 1, "orderCount": 1, "extra": "x"}],
         "sellTopEntries": [{"price": 2.0, "quantity": 2, "orderCount": 1, "extra": "y"}],
         "buyVolume": 1, "sellVolume": 1, "weeklyAveragePrice": 1.5, "unknown": {"a": 1}},
        {"success": True, "itemId": "missing_item_id_field",
         "buyTopEntries": [{"price": 3.0, "quantity": 1}],
         "sellTopEntries": [{"price": 4.0, "quantity": 1}]},
        {"success": True, "itemId": "uppercase_like_tests",
         "buyTopEntries": [{"price": 1200.0, "quantity": 64}],
         "sellTopEntries": [{"price": 1450.0, "quantity": 64}],
         "buyVolume": 15000, "sellVolume": 12000, "weeklyAveragePrice": 1300.0},
    ]
    adapt_corpus("adapt_edge", edge_payloads)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
