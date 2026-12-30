# [S] Eliminate full checkout in queue-build select and abort Windows on Linux failure

## Goal

Keep [#2910](https://github.com/kixel-ai/quest/pull/2910)'s parallel Windows queue gate while eliminating its two merge-queue regressions: remove the full `fetch-depth: 0` checkout on 100% of candidates in `queue-build.yml`'s `select` job, and abort an active candidate early in `quest-land` when `Queue build / Linux` fails so Linux failures never stall the merge queue waiting on `windows-2022`.

Non-goals: reverting parallel Windows execution when both Linux and Windows pass, or changing `quest`'s required ruleset context (`Queue build / Build`).

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit): ✅ keep [#2910](https://github.com/kixel-ai/quest/pull/2910) and fix forward rather than reverting it back to sequential Linux-then-Windows execution, because parallel execution cuts passing Windows candidate latency long-term once `select`'s redundant checkout and Linux-failure stall are removed (rejected: reverting `#2910`; fixing only `select` while keeping 20-minute Linux-failure stalls).

Implementation details:

1. **Zero-checkout `select` job & cleanup (`.github/workflows/queue-build.yml:20-73`, `scripts/queue-build.ts`, `docs/windows.md`):**
   - Query `gh api repos/$GITHUB_REPOSITORY/compare/main...$GITHUB_SHA` first in `select` (same pattern as `.github/workflows/nix-cache.yml:101-104`); when `status == "ahead"`, `total_commits < 250`, and `(.files | length) < 300`, match `.files[].filename` and `.previous_filename` against the Windows path patterns with **zero checkout**.
   - Fall back to a blobless/sparse git fetch (`--filter=blob:none --no-checkout`) only when the compare response is truncated or non-ahead.
   - Delete the dead `if (import.meta.main)` CLI entrypoint and unused `readFileSync`/`appendFile` imports in `scripts/queue-build.ts:4-5, 33-42`.
   - Update `docs/windows.md:13, 150-154` so it documents the parallel Windows queue gate rather than describing Windows tasks as nightly-only.
2. **Early candidate abort & workflow cancellation on Linux failure (`packages/land/src/land-queue.ts:1768-1780`):**
   - While polling an active candidate whose required check (`Queue build / Build`) is still pending/absent, inspect the candidate's sibling check runs on the candidate SHA: when `Queue build / Linux` has already concluded with failure/cancellation/timed-out while `Queue build / Windows` is still queued or in progress, treat the candidate as failed immediately (capturing the Linux failure details for handback/bisection) and cancel the candidate's in-flight workflow run via GitHub API so `windows-2022` minutes are freed immediately. A failed `Select` needs no handling: it skips Windows, so `Build` fails promptly.

Tests: add unit/fake-GitHub tests in `packages/land/test/` verifying early candidate failure and workflow cancellation when `Linux` fails while `Windows` is in progress (and confirming normal completion when both pass), plus `scripts/queue-build.test.ts` covering both compare-API selection and truncated-compare fallback; verify `just check` and `just test`.
