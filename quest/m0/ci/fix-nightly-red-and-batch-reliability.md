# [M] Fix nightly red-suite automation data loss, batch checkpoint poisoning, and promote/platform bugs

## Goal

Fix the verified reliability and data-loss bugs across nightly red-suite automation (`packages/land/src/land-watch-red.ts`), nightly batching and promotion (`scripts/nightly/{batch,promote}.ts`, `.github/workflows/{promote,platform}.yml`), and Windows path selection (`scripts/queue-build.ts` vs `.github/workflows/queue-build.yml`), preserving the documented `stable`-backport draft-rebuild rule (`docs/github-actions.md`).

Non-goals: CLI release/rollback orchestration (tracked in `/quest/m0/ci/fix-release-rollback-and-installer-bugs.md`), expanding automated revert scope beyond draft PRs on release-gating suites, or changing the 30-day bisect ROI readout (`/quest/m1/evaluate-nightly-bisect-roi.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ fix `land-watch-red.ts`, `batch.ts`, `promote.ts`, and `platform.yml` reliability bugs in one nightly-automation PR while preserving `docs/github-actions.md`'s rule that a `stable`-only backport replaces a reviewed cut PR with a fresh draft (rejected: refusing to close a reviewed cut PR when `stable` advances, which would strand stale promotions; bundling unrelated CLI release/installer changes here).

- **Make `packages/land/src/land-watch-red.ts` durable, paginated, multi-unit, and multi-platform safe:**
  - Decouple `automate()` from `red.handled` (`land-watch-red.ts:493-522`) into a persisted, idempotent intent queue (matching `advanceFilings`) keyed by `(suite, platform, lastGreenSha)` with bounded pruning, so transient GitHub 5xx/429 or `AbortError` during shutdown never permanently marks an unhandled run as done.
  - Paginate scheduled workflow runs in `scanRed()` (`land-watch-red.ts:469-471`) across the 7-day window instead of stopping at `per_page=100` (preventing lost failures and invisible `lastGreen` runs on repos with >100 scheduled runs/week).
  - Fix `verifiedSuitePass()` (`land-watch-red.ts:311-327`) to require **every** emitted `quest: suite-result v1` sub-unit line for `${suite}:*` (at least one, zero skipped/failed) to pass before certifying green.
  - Fetch `existing` remote revert branch commits before passing `lease: existing` to `push()` (`land-watch-red.ts:673` -> `land-head.ts:36`), handle single-step multi-commit merge commits without reverting an entire merge commit as a single culprit (`land-watch-red.ts:346,655-686`), and track `failingSuites()` per `(suite, platform)` (`land-watch-red.ts:819-833`) so a long-red Linux suite never hides a fresh Windows regression.
- **Fix `scripts/nightly/batch.ts`, `scripts/nightly/promote.ts`, `.github/workflows/platform.yml`, and `scripts/queue-build.ts`:**
  - In `batch.ts:183-185,223-247`, do not emit unvisited suites into `carried.unseen` when `scan()` stops on `Exhausted` (`requestLimit`), so a capped scan can never permanently erase older checkpoints.
  - In `promote.ts:103-106,266,289` and `promote.yml:99`: use `--force-with-lease` on stock promotions too (preserving the documented `stable`-backport fresh-draft behavior at `promote.ts:154`), normalize and verify `command()` stays inside repo root (closing `./../` traversal), and pass the promotion plan via file instead of the `PLAN` env var (avoiding Linux `E2BIG`).
  - Deduplicate `.github/workflows/platform.yml`'s `platform` and `platform-cache` jobs into a shared composite action, fixing the invalid-`os` Windows-runner fallback (`platform.yml:116-135`) and restoring `--no-local-cache` in `platform-cache`, and drive `WINDOWS_SENSITIVE_PATHS` (`scripts/queue-build.ts` vs `queue-build.yml`) from one source of truth (including `scripts/release/*.ps1`, `mise.toml`, `.github/actions/setup-mise/`).
- **Proof & verification:**
  - Add state-machine tests covering `land-watch-red` (pagination, multi-unit partial pass, multi-platform streak, merge commits, transient failure retry), `batch.ts` (`Exhausted` checkpoint preservation), and `promote.ts` (lease-guarded stock push, path-traversal rejection, file-based plan).
  - Run `just gate`.

## Related

- [Evaluate nightly bisect and draft revert ROI after 30 days](/quest/m1/evaluate-nightly-bisect-roi.md) - evaluates live bisect/revert ROI once these reliability bugs are fixed
