#!/usr/bin/env python3
"""Phase 0 task: capture a few live item-details payloads as ground truth.

Writes `fixtures/live-item-details.json` holding the raw `BazaarItemReply`
envelopes for a small sample, so the TypeScript port and the mock fixtures can
be checked against the real upstream shape. Never prints the API key.

Usage:
    python scripts/fetch_item_details_ground_truth.py [item_id ...]
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SAMPLE = ["enchanted_diamond", "wheat", "mite_gel"]


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        env[key.strip()] = value.strip()
    return env


def main() -> int:
    env = {**load_env(ROOT / ".env"), **os.environ}
    base = env.get("CRAFTERSMC_API_BASE_URL", "https://api.craftersmc.net").rstrip("/")
    key = env.get("CRAFTERSMC_API_KEY", "")
    header = env.get("CRAFTERSMC_API_KEY_HEADER", "X-API-Key")
    if not key:
        print("no CRAFTERSMC_API_KEY available", file=sys.stderr)
        return 2

    sample = sys.argv[1:] or DEFAULT_SAMPLE
    captured: dict[str, object] = {}

    for item_id in sample:
        quoted = urllib.parse.quote(item_id, safe="")
        url = f"{base}/v1/skyblock/bazaar/{quoted}/details"
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/json",
                "User-Agent": "BZ-Flip-Phase0/1.0",
                header: key,
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = response.read().decode("utf-8")
                record = {
                    "http_status": response.status,
                    "request_path": f"/v1/skyblock/bazaar/{quoted}/details",
                    "payload": json.loads(body),
                }
                print(f"{item_id}: HTTP {response.status} ok")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:400]
            record = {
                "http_status": exc.code,
                "request_path": f"/v1/skyblock/bazaar/{quoted}/details",
                "error_body": detail,
            }
            print(f"{item_id}: HTTP {exc.code} {exc.reason}")
        except Exception as exc:  # noqa: BLE001
            record = {
                "http_status": None,
                "request_path": f"/v1/skyblock/bazaar/{quoted}/details",
                "error_body": f"{exc.__class__.__name__}: {exc}",
            }
            print(f"{item_id}: failed {exc.__class__.__name__}")

        captured[item_id] = record

    out = ROOT / "fixtures" / "live-item-details.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        json.dumps(
            {"sample": sample, "responses": captured},
            indent=2,
            sort_keys=False,
        )
        + "\n",
        encoding="utf-8",
    )

    # Show the shape of the first success for the record.
    for item_id, record in captured.items():
        payload = record.get("payload")
        if isinstance(payload, dict):
            print(f"\n--- {item_id} keys: {sorted(payload.keys())}")
            print(json.dumps(payload, indent=2)[:1200])
            break

    print(f"\nwrote {out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
