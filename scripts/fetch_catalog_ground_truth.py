#!/usr/bin/env python3
"""Phase 0 task: fetch the live Bazaar catalog once and record ground truth.

Writes `docs/catalog_ground_truth.json` (item count, exact casing samples, the
response envelope shape) and prints a summary. Never prints the API key.

Usage:
    python scripts/fetch_catalog_ground_truth.py
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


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


def classify(item_id: str) -> str:
    if re.fullmatch(r"[a-z0-9_]+", item_id):
        return "lower_snake"
    if re.fullmatch(r"[A-Z0-9_]+", item_id):
        return "upper_snake"
    return "mixed"


def main() -> int:
    env = {**load_env(ROOT / ".env"), **os.environ}
    base = env.get("CRAFTERSMC_API_BASE_URL", "https://api.craftersmc.net").rstrip("/")
    key = env.get("CRAFTERSMC_API_KEY", "")
    header = env.get("CRAFTERSMC_API_KEY_HEADER", "X-API-Key")

    if not key:
        print("no CRAFTERSMC_API_KEY available", file=sys.stderr)
        return 2

    url = f"{base}/v1/resources/skyblock/bazaar/items"
    request = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "BZ-Flip-Phase0/1.0", header: key},
    )
    print(f"GET {url}  (key present, len={len(key)}, header={header})")

    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status = response.status
            ctype = response.headers.get("Content-Type")
            etag = response.headers.get("ETag")
            body = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        print(f"HTTP {exc.code}: {exc.reason}", file=sys.stderr)
        snippet = exc.read().decode("utf-8", errors="replace")[:300]
        print(f"body: {snippet}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001
        print(f"request failed: {exc.__class__.__name__}: {exc}", file=sys.stderr)
        return 1

    print(f"status: {status}  content-type: {ctype}  etag: {etag}")

    payload = json.loads(body)
    envelope = "bare-array" if isinstance(payload, list) else "object"
    if isinstance(payload, list):
        items = payload
        wrapper_keys = None
        success = None
    else:
        wrapper_keys = sorted(payload.keys())
        success = payload.get("success")
        items = payload.get("items") or payload.get("data") or []

    if not isinstance(items, list):
        print(f"unexpected items shape: {type(items)}", file=sys.stderr)
        return 1

    ids = [str(i) for i in items]
    kinds = Counter(classify(i) for i in ids)
    duplicates = [i for i, n in Counter(ids).items() if n > 1]

    report = {
        "fetched_from": url,
        "http_status": status,
        "content_type": ctype,
        "etag": etag,
        "envelope": envelope,
        "wrapper_keys": wrapper_keys,
        "success_field": success,
        "item_count": len(ids),
        "unique_item_count": len(set(ids)),
        "casing_breakdown": dict(kinds),
        "duplicate_ids": duplicates,
        "first_20_ids": ids[:20],
        "contains_uppercase_example": "ENCHANTED_DIAMOND" in ids,
        "contains_lowercase_example": "enchanted_diamond" in ids,
        "sorted_ids": sorted(ids),
    }

    out = ROOT / "docs" / "catalog_ground_truth.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    print(f"envelope: {envelope}  wrapper keys: {wrapper_keys}  success={success}")
    print(f"item count: {len(ids)}  unique: {len(set(ids))}")
    print(f"casing: {dict(kinds)}")
    print(f"duplicates: {duplicates or 'none'}")
    print(f"first 20: {ids[:20]}")
    print(f"wrote {out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
