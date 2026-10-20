# Agent Handover: Repository Cleanup & Markdown Consolidation Plan

## Context & Current State
The project has successfully completed its Cloudflare migration (Phase 0 through 4).
- **Backend Worker**: `apps/api` (`bz-flip-api`) with D1 database `bz-flip-db` and scheduled cron tick (`* * * * *`). Upstream fetch bug was resolved and catalog has 285 items populating into D1.
- **Frontend Pages**: `apps/web` (`bz-flip-web`) deployed to Cloudflare Pages with service binding `BACKEND -> bz-flip-api`.
- **Legacy Flask App Backup**: `legacy-flask-backup.zip` has already been generated in the repository root containing `app/`, `tests/`, `run.py`, `requirements.txt`, and `pytest.ini`.

The goal of this task is to complete the workspace cleanup and consolidate loose documentation so the repository is clean, modern, and easy to maintain.

---

## Decisions Reached with User (Do Not Re-litigate)
1. **Flask Code**: Retain as `legacy-flask-backup.zip` at the root. Delete the unzipped directories (`app/`, `tests/`, `.venv/`, `.pytest_cache/`, `data/`, etc.).
2. **Documentation Consolidation**: Consolidate all historical, architectural, and operational notes into a single file named `REFERENCE.md` at the repository root. Do not touch or overwrite `README.md`.
3. **Temporary & Duplicate Files**: Delete `dsh-session-*.zip`, `agent/` (duplicate of `.agents/skills`), and `.tmp/`.
4. **Preserved Folders**: Keep `fixtures/golden/` (Vitest test suite depends on it!), `scripts/` (tooling and fixture generators), and `.agents/`.

---

## Step-by-Step Execution Plan

### Step 1: Remove Unzipped Legacy Python Artifacts
The archive `legacy-flask-backup.zip` already exists at the repo root.
Remove the following legacy files and directories:
- `app/`
- `tests/`
- `run.py`
- `requirements.txt`
- `pytest.ini`
- `data/`
- `.pytest_cache/`
- `.venv/` (if present)

### Step 2: Remove Unnecessary Temporary & Duplicate Artifacts
- Delete `dsh-session-session-779be71e-ec3c-4d3b-a7f3-f8407dfdba64.zip`
- Delete `agent/` (duplicate of `.agents/skills`)
- Delete `.tmp/`

### Step 3: Consolidate Loose Markdown Notes into `REFERENCE.md`
Synthesize and extract the valuable knowledge from the following files into a single, comprehensive `REFERENCE.md` at the root:
- `CLOUDFLARE_MIGRATION_PLAN.md` (Architecture diagram, phase status, key invariants)
- `CLOUDFLARE_FIX_GUIDE.md` (Diagnostic CLI commands, D1 queries, runtime gotchas, tail error taxonomy)
- `Implementation Plan (initial).md` & `PROJECT_SUMMARY.md` (Core domain logic, profit math principles)
- `cold_start_summary.md` & `session_summary.md` (User decisions, background context)
- `cloudflare-setup.md` (Environment details, DSH Node toolchain notes)

#### Sections to include in `REFERENCE.md`:
1. **Architecture & Invariants**: Service binding proxy, scheduled refresher isolation, password gate HMAC session cookie, verbatim snake_case item IDs.
2. **Operations & Diagnostic Runbook**:
   - Wrangler commands (`whoami`, `secret put`, `tail`, `deploy`).
   - Essential D1 diagnostic SQL queries (`refresher_meta`, item status counts, error inspection).
   - Tail log error taxonomy (e.g., `Illegal invocation` fetch fix, 429 backoff).
3. **Core Domain Math & Parity Constraints**:
   - `big.js` half-up (`Big.RM = 1`) for profit/ROI.
   - Two rounding rules (profit vs lookback diffs).
   - Sort semantics (nulls first on asc, nulls last on desc).
4. **CraftersMC API Reference**: Catalog & detail endpoint structures, rate limits (~40 req / 5 min).
5. **Historical Decisions Log**: Summary of Flask-to-Cloudflare architectural choices.

### Step 4: Delete the Merged Markdown Files
Once `REFERENCE.md` is written and verified, delete the loose source files:
- `CLOUDFLARE_FIX_GUIDE.md`
- `CLOUDFLARE_MIGRATION_PLAN.md`
- `Implementation Plan (initial).md`
- `PROJECT_SUMMARY.md`
- `cold_start_summary.md`
- `session_summary.md`
- `cloudflare-setup.md`

**Files to KEEP**:
- `README.md`

### Step 5: Verification & Sanity Checks
Run the test suites to ensure nothing broken:
1. `npx vitest run --project logic` (from `apps/api`) — Verify all 142 logic tests pass and golden fixtures are accessible.
2. `npx tsc --noEmit` (from `apps/api`) — Ensure TypeScript compiles cleanly.
3. Check `git status` to verify the workspace is clean and organized.
