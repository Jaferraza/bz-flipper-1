#!/usr/bin/env python3
"""Scan git history and the working tree for secret-shaped strings.

Used by Phase 0 of CLOUDFLARE_MIGRATION_PLAN.md as a stand-in for `gitleaks`
(no Go toolchain here). Exit code 0 = clean, 1 = findings.

Reports only a redacted fingerprint of each match, never the value itself.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
from hashlib import sha256

# Files/dirs that are third-party vendor trees, not project code.
SKIP_DIRS = {
    ".git", ".venv", "node_modules", ".wrangler", ".agents", ".pytest_cache",
    "dist", ".tmp",
}

# Generated lockfiles carry package integrity hashes (e.g. sha512-...), which
# are 40+ character base64 strings that would otherwise trip the token pattern.
# They are not secrets and are regenerated from package.json, so skip them.
SKIP_FILES = {
    "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "bun.lock",
}

# Patterns that indicate a real secret rather than a placeholder.
#
# Two deliberate false-positive reductions, both noted so they are auditable:
#  * `cloudflare-token`: a 40-char all-hex string is overwhelmingly a git object
#    id (this repo's own docs cite commit hashes), while real Cloudflare tokens
#    mix case and non-hex characters. All-hex 40-char strings are skipped.
#  * `assigned-secret`: the value must not begin with a code-ish prefix
#    (`config.`, `env.`, `os.`, `process.`, `import.`), which is what an
#    attribute read such as `api_key=config.CRAFTERSMC_API_KEY` looks like.
HEX40 = re.compile(r"^[0-9a-fA-F]{40}$")
CODE_PREFIX = re.compile(r"^(?:config|env|os|process|import|self|this)\.")

PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("uuid-api-key", re.compile(
        r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
        r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")),
    ("aws-access-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("github-token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b")),
    ("cloudflare-token", re.compile(r"\b(?:Bearer\s+)?[A-Za-z0-9_-]{40}\b")),
    ("private-key-block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("assigned-secret", re.compile(
        r"(?i)\b(?:api[_-]?key|secret|password|passwd|token)\b\s*[:=]\s*"
        r"[\"']?([A-Za-z0-9_\-./+=]{16,})[\"']?")),
]

# Values that look like secrets but are explicitly placeholders.
ALLOWLIST_SUBSTRINGS = (
    "your", "example", "placeholder", "changeme", "change-me", "xxx",
    "redacted", "<", ">", "${", "{{", "null", "none", "undefined",
    "test-secret", "dev-secret", "dummy", "fake", "sample",
)


def redact(value: str) -> str:
    return f"len={len(value)} sha256={sha256(value.encode()).hexdigest()[:12]}"


def is_placeholder(value: str) -> bool:
    low = value.lower()
    return any(sub in low for sub in ALLOWLIST_SUBSTRINGS)


def scan_text(label: str, text: str) -> list[str]:
    findings: list[str] = []
    for name, pattern in PATTERNS:
        for match in pattern.finditer(text):
            value = match.group(1) if match.groups() else match.group(0)
            if is_placeholder(value):
                continue
            if name == "cloudflare-token" and HEX40.match(value):
                continue  # git object id, not a bearer token
            if name == "assigned-secret" and CODE_PREFIX.match(value):
                continue  # attribute read such as api_key=config.SOME_KEY
            findings.append(f"{label}: {name} -> {redact(value)}")
    return findings


def iter_worktree_files(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for filename in filenames:
            if filename in SKIP_FILES:
                continue
            yield os.path.join(dirpath, filename)


def scan_worktree(root: str) -> list[str]:
    findings: list[str] = []
    for path in iter_worktree_files(root):
        rel = os.path.relpath(path, root)
        # .env holds the live key by design and is git-ignored; it is reported
        # separately by main() so it is visible without counting as a leak.
        if rel in {".env", os.path.join(".dev.vars"), ".dev.vars"}:
            continue
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as handle:
                text = handle.read()
        except OSError as exc:
            findings.append(f"{rel}: unreadable ({exc.__class__.__name__})")
            continue
        findings.extend(scan_text(rel, text))
    return findings


def git(*args: str, root: str) -> str:
    result = subprocess.run(
        ["git", *args], cwd=root, capture_output=True, text=True,
        encoding="utf-8", errors="replace",
    )
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout


def scan_history(root: str) -> list[str]:
    """Scan every blob reachable from every ref, plus commit metadata."""
    findings: list[str] = []
    seen_objects: set[str] = set()

    try:
        revs = git("rev-list", "--all", root=root).split()
    except RuntimeError as exc:
        findings.append(f"history: {exc}")
        return findings

    for rev in revs:
        meta = git("log", "-1", "--format=%an <%ae>%n%s%n%b", rev, root=root)
        findings.extend(scan_text(f"commit {rev[:8]} message", meta))
        # ls-tree -z record shape: "<mode> <type> <hash>\t<path>\0"
        for line in git("ls-tree", "-r", "-z", rev, root=root).split("\0"):
            if not line:
                continue
            meta_part, _, path = line.partition("\t")
            fields = meta_part.split(" ")
            if len(fields) < 3:
                continue
            kind, obj_hash = fields[1], fields[2]
            if obj_hash in seen_objects:
                continue
            seen_objects.add(obj_hash)
            if kind != "blob":
                continue
            if path.split("/")[0] in SKIP_DIRS:
                continue
            if path.split("/")[-1] in SKIP_FILES:
                continue
            try:
                blob = git("cat-file", "-p", obj_hash, root=root)
            except RuntimeError:
                continue
            findings.extend(scan_text(f"blob {obj_hash[:8]} ({path})", blob))
    return findings


def main() -> int:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if len(sys.argv) > 1:
        root = os.path.abspath(sys.argv[1])

    print(f"secret scan root: {root}")
    history = scan_history(root)
    worktree = scan_worktree(root)

    # The .env file is intentionally git-ignored and holds the live key; report
    # it separately so it is visible without being treated as a repo leak.
    env_path = os.path.join(root, ".env")
    env_note = "absent"
    if os.path.exists(env_path):
        with open(env_path, "r", encoding="utf-8", errors="ignore") as handle:
            env_hits = scan_text(".env (git-ignored, live key expected)", handle.read())
        env_note = f"{len(env_hits)} secret-shaped value(s) present (expected)"

    print(f"history findings: {len(history)}")
    for line in history:
        print(f"  {line}")
    print(f"worktree findings: {len(worktree)}")
    for line in worktree:
        print(f"  {line}")
    print(f".env: {env_note}")

    leaked = history + worktree
    if leaked:
        print("\nRESULT: FAIL — potential secrets in tracked content or history")
        return 1
    print("\nRESULT: PASS — no secrets in tracked content or git history")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
