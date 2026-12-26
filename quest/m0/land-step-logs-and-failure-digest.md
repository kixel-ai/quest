# [M] Fix quest-land step-log isolation, add quest test failure digests, and capture non-quest-test units

## Goal

Restore automatic transient-infrastructure retries, readable drop comments/alerts, and complete `queue_events.failures` telemetry across every repository using `quest-land`, by:

1. Fixing `failingStepLog()` in `packages/land/src/land-watch-flaky.ts` so composite actions (such as `.github/actions/queue-run`) and trailing `##[end-action ...]` lines no longer cause `found: false` (which currently disables `transientInfraFailure()` and leaks `Post job cleanup` / `ci-cache-gc.sh` into drop comments and alerts).
2. Printing a bounded trailing failure digest at the end of `quest test` (`packages/cli/src/ci/test.ts`) containing the last lines of only the failed task(s), so parallel passing packages never push the actual error out of drop excerpts.
3. Extending `failedUnits()` (`packages/land/src/land-watch-red.ts` / `land-watch.ts`) to recognize generic CI error unit markers (such as `##[error]ci: <phase> <unit> failed`) in addition to `quest: <unit> failed`, closing the 29%–67% empty-`failures` telemetry blind spot in `queue_events`.

Non-goals: storing full CI job logs in R2 (tracked in [ci-log-storage-and-viewer.md](/quest/m0/ci/ci-log-storage-and-viewer.md)), changing `queue` alert schema fields (`candidate_sha`, tracked in [land-outage-only-alerts-and-filed-issue.md](/quest/m0/land-outage-only-alerts-and-filed-issue.md)), or altering `quest test` exit codes or cache keys.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ fix all three log-pipeline seams together because they share the same failure-signal path from runner output → `failingStepLog()` → `transientInfraFailure()` / `jobBlocks()` / `jobExcerpts()` / `queue_events.failures` (rejected: increasing excerpt byte limits, which still quotes post-job cleanup and floods PR comments with passing sibling suites).

Verified failure modes from recent queue drops:
- In `packages/land/src/land-watch-flaky.ts:81-97`, `failingStepLog()` checks `ended = erred.filter((step) => isError(step.at(-1)!))` and requires `some.length === (job.failures ?? 1)`. When a composite action emits `##[end-action id=...;outcome=failure;...]` after `##[error]Process completed with exit code 1.` (observed on [kixel-ai/quest#2714](https://github.com/kixel-ai/quest/pull/2714)) or spans multiple `##[group]Run ` blocks, `failingStepLog()` returns `found: false`, which makes `transientInfraFailure()` return `undefined` (`land-watch-flaky.ts:127`) and makes `jobBlocks()` fall back to the raw job log tail (`Post job cleanup.` / `ci-cache-gc.sh`, observed on [#2508](https://github.com/kixel-ai/quest/pull/2508) and [#2478](https://github.com/kixel-ai/quest/pull/2478)).
- Under `just gate --fail-fast --no-phases`, passing sibling suites print hundreds of lines after a failing `format` or `test-packages` task, pushing the real diagnostic above the excerpt window.
- Over 7 days, `queue_events.failures` was empty on 55.8% of `moq-dev/moq` and 29.2% of `kixel-ai/quest` `failed_checks` drops.

Implementation:

- **Composite-safe `failingStepLog()` (`packages/land/src/land-watch-flaky.ts`)**:
  - Strip trailing `Post job cleanup.`, `Cleaning up orphan processes`, and `COMPLETED` (`A job completed hook...`) sections from the job log **before** fallback cutting, so post-job cleanup can never appear in `jobBlocks()` or `jobExcerpts()` even when `found` is `false`.
  - Ignore trailing runner control lines (`##[end-action ...]`, `##[endgroup]`) when checking whether a step ends with `##[error]`.
  - Handle composite actions (`queue-run`), where one GitHub Actions job step contains multiple `##[group]Run ` sub-blocks and emits `##[end-action ...;outcome=failure;...]`: group sub-steps belonging to one failing composite action or locate the failing step block via the failing step name/index and `##[error]` markers so `found: true` reliably holds for real failures while still excluding `continue-on-error` steps.
  - Ensure `transientInfraFailure()` verifies against the isolated failing step output (and never matches cleanup hooks or script echoes).
- **Trailing failure digest in `quest test` (`packages/cli/src/ci/test.ts`)**:
  - While streaming task output, keep a small bounded ring buffer (e.g. last 40 lines / 8 KiB) per running unit.
  - When a run exits non-zero, print a concise, clearly delimited failure digest at the very end (after cancelling siblings and before the final `quest: N passed, M failed` summary) repeating the buffered tail of **only** failed units (never cancelled/passing ones), so the last ~100 lines of any `quest test` log always hold the exact compiler, lint, or test failure.
- **Broader unit/failure extraction (`packages/land/src/land-watch-red.ts`, `packages/land/src/land-watch.ts`, `packages/land/src/land-queue.ts`)**:
  - Keep `failedUnits()`'s existing `quest: <unit> failed` match first (preserving exact `red.json` suite attribution), and add a queue-failure unit extractor for `FailedJob.units` (or `queue_events.failures`) that also captures `##[error]ci: <phase> <unit> failed` lines and ensures own-queue required-check drops (such as `skipped, not success` or check-run-only failures without a matching Actions job failure) still record a structured entry in `queue_events.failures` rather than `[]`.
- **Tests**:
  - Add regression fixtures in `packages/land/test/land-watch-recovery.test.ts` and `packages/land/test/land-watch-logs.test.ts` using real composite-action (`##[end-action ...]`) and `ci-cache-gc.sh` post-job-cleanup logs, verifying both excerpt cleanliness and `transientInfraFailure()` detection.
  - Add unit tests in `packages/cli/test/test.test.ts` verifying the trailing failure digest omits passing/cancelled sibling output and stays bounded.
  - Run `just check` and `just test`.

## Related

- [Stop quest-land routine alerts, add candidate_sha on restore_refused, and add filed_issue telemetry action](/quest/m0/land-outage-only-alerts-and-filed-issue.md) - sibling drop alert improvement
- [Add R2 CI log storage, redaction, and kixel.quest log viewer](/quest/m0/ci/ci-log-storage-and-viewer.md) - full log retention beyond excerpts
