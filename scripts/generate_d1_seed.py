#!/usr/bin/env python3
"""Generate `apps/api/seed/development.sql` — a deterministic local D1 seed.

Used by the Worker test suite (via `test/helpers.ts`) and by `wrangler d1 execute
--local` for a populated dev database. Values come from the *Flask* adapter, so
the seed describes exactly what the ported TypeScript is expected to produce.

The seed covers the seven legacy mock items (`fixtures/bazaar-item-details.mock.json`)
plus the three real item ids captured live in Phase 0, so tests exercise both the
pre-hosting fixtures and real lowercase ids.

Usage:
    python scripts/generate_d1_seed.py
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.bazaar_adapter import adapt_bazaar_item  # noqa: E402

OUT = ROOT / "apps" / "api" / "seed" / "development.sql"

# Fixed so the seed file is byte-identical across regenerations.
SEED_NOW = int(datetime(2026, 10, 11, 12, 0, 0, tzinfo=timezone.utc).timestamp())


def sql_value(value: object) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return repr(value)
    text = str(value).replace("'", "''")
    return f"'{text}'"


def adapt(payload: dict) -> dict:
    state = adapt_bazaar_item(
        payload=payload,
        fetch_time=datetime(2026, 10, 11, 12, 0, 0, tzinfo=timezone.utc),
    )
    return state.to_dict()


def collect_payloads() -> list[dict]:
    payloads: list[dict] = list(
        json.loads((ROOT / "fixtures" / "bazaar-item-details.mock.json").read_text("utf-8")).values()
    )

    # Add the real ids captured live, so the suite also covers lowercase snake_case.
    live_path = ROOT / "fixtures" / "live-item-details.json"
    if live_path.exists():
        live = json.loads(live_path.read_text("utf-8"))
        for record in live["responses"].values():
            if isinstance(record.get("payload"), dict):
                payloads.append(record["payload"])

    # Two synthetic rows the mock set lacks, so the UI has interesting cases:
    # a never-fetched item and a stale one.
    payloads.append({
        "success": True,
        "itemId": "never_fetched_item",
        "buyTopEntries": [],
        "sellTopEntries": [],
        "buyVolume": None,
        "sellVolume": None,
        "weeklyAveragePrice": None,
    })
    return payloads


def main() -> int:
    payloads = collect_payloads()
    states = [adapt(p) for p in payloads]
    # De-duplicate on itemId, last occurrence wins.
    by_id: dict[str, dict] = {}
    for state in states:
        by_id[state["itemId"]] = state

    lines: list[str] = [
        "-- GENERATED FILE - do not edit by hand.",
        "-- Produced by scripts/generate_d1_seed.py from the Flask adapter, so the",
        "-- seeded values are exactly what fixtures/golden/ says the port must produce.",
        f"-- Seed instant: {datetime.fromtimestamp(SEED_NOW, timezone.utc).isoformat()}",
        "",
        "-- Auth throttling and the rolling guard start empty.",
        "DELETE FROM login_failures;",
        "DELETE FROM upstream_log;",
        "DELETE FROM item_history;",
        "DELETE FROM favorites;",
        "DELETE FROM item_state;",
        "DELETE FROM catalog;",
        "DELETE FROM refresher_meta;",
        "",
        "INSERT INTO refresher_meta (key, value) VALUES ('enabled', '1');",
        "INSERT INTO refresher_meta (key, value) VALUES ('warmup_done', '0');",
        "",
    ]

    for item_id in sorted(by_id):
        state = by_id[item_id]
        display = (state["displayName"] or item_id).replace("'", "''")
        lines.append(
            "INSERT INTO catalog (item_id, display_name, first_seen_at, last_seen_at) "
            f"VALUES ({sql_value(item_id)}, '{display}', {SEED_NOW}, {SEED_NOW});"
        )

    lines.append("")

    for item_id in sorted(by_id):
        state = by_id[item_id]
        # The synthetic never-fetched row is left 'pending' with no timestamps, so
        # the rotation-sorting test has a genuine never-attempted item to find.
        if item_id == "never_fetched_item":
            lines.append(
                "INSERT INTO item_state (item_id, status, last_attempt_at, priority) "
                f"VALUES ({sql_value(item_id)}, 'pending', NULL, 0);"
            )
            continue

        columns = [
            "item_id", "buy_order_price", "sell_offer_price", "buy_volume", "sell_volume",
            "weekly_average_price", "spread", "tax_amount", "profit_per_flip", "roi_percent",
            "best_buy_quantity", "best_sell_quantity", "state_hash",
            "last_success_at", "last_attempt_at", "status", "consecutive_failures", "priority",
        ]
        values = [
            sql_value(item_id),
            sql_value(state["buyOrderPrice"]),
            sql_value(state["sellOfferPrice"]),
            sql_value(state["buyVolume"]),
            sql_value(state["sellVolume"]),
            sql_value(state["weeklyAveragePrice"]),
            sql_value(state["spread"]),
            sql_value(state["taxAmount"]),
            sql_value(state["profitPerFlip"]),
            sql_value(state["roiPercent"]),
            sql_value(state["bestBuyQuantity"]),
            sql_value(state["bestSellQuantity"]),
            sql_value(state["stateHash"]),
            str(SEED_NOW),
            str(SEED_NOW),
            "'ok'",
            "0",
            "0",
        ]
        lines.append(
            f"INSERT INTO item_state ({', '.join(columns)}) VALUES ({', '.join(values)});"
        )

    lines.append("")

    # One history point per item so the detail view and lookback diffs have data.
    for item_id in sorted(by_id):
        state = by_id[item_id]
        if item_id == "never_fetched_item":
            continue
        captured = SEED_NOW - 7200  # 2 h before the seed instant
        lines.append(
            "INSERT INTO item_history (item_id, captured_at, buy_order_price, "
            "sell_offer_price, buy_volume, sell_volume, spread, tax_amount, "
            "profit_per_flip, roi_percent, state_hash) VALUES ("
            + ", ".join([
                sql_value(item_id),
                str(captured),
                sql_value(state["buyOrderPrice"]),
                sql_value(state["sellOfferPrice"]),
                sql_value(state["buyVolume"]),
                sql_value(state["sellVolume"]),
                sql_value(state["spread"]),
                sql_value(state["taxAmount"]),
                sql_value(state["profitPerFlip"]),
                sql_value(state["roiPercent"]),
                sql_value(f"seed-prior-{state['stateHash']}"),
            ])
            + ");"
        )

    lines.append("")
    # Two favorites so tests and the local UI have something to show.
    favorites = ["enchanted_diamond", "wheat"]
    for index, item_id in enumerate(favorites):
        if item_id in by_id:
            lines.append(
                "INSERT INTO favorites (item_id, created_at) VALUES "
                f"({sql_value(item_id)}, {SEED_NOW + index});"
            )

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size:,} bytes, {len(by_id)} items)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
