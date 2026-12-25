# [S] Retry once when a runner shuts down mid-build

## Goal

Stop `quest-land` from handing back and alerting on PRs whose merge-queue build was killed by a self-hosted runner shutdown mid-step, by giving a pick one unchanged retry when every failing job has a `cancelled` step, zero `failure` steps, and did not hit `timeout-minutes`.

Non-goals: retrying real step failures, timed-out jobs, or mixed shutdown-and-failure runs; trusting PR-writable job logs past step 1; retrying a pick more than once (`record.retried` / `active.infraRetried` still hands back a second failure); or pausing the runner on mid-step shutdowns.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after host reboots and NixOS switches mid-job dropped `kixel-ai/rind#2810`, `moq-dev/moq#13852`, and `kixel-ai/quest#2498` with zero failed tests):
- ✅ Plan a parallel quest closing `kixel-ai/quest#2531` alongside the queue-alert guard and quest delete/modify conflict resolution (rejected: leaving `#2531` for `/quest-import`).

Implementation:

- **Verify GitHub Actions API signals first**:
  - Confirm from GitHub's jobs and check-run annotations API how a job stopped by `timeout-minutes` differs from a mid-step runner shutdown (`job.conclusion === "failure"`, running step `conclusion === "cancelled"`, zero steps with `conclusion === "failure"`, annotation `"The operation was canceled."` vs timeout annotation/conclusion) so timed-out jobs are never misclassified as runner shutdowns.
- **Structured mid-step shutdown detection (`packages/land/src/land-watch.ts`, `packages/land/src/land-watch-flaky.ts`, `packages/land/src/land-queue.ts`, `packages/land/src/land-recovery.ts`)**:
  - Capture step conclusions (and check-run annotations when needed to exclude `timeout-minutes`) on `FailedJob` from GitHub's API rather than parsing post-step logs.
  - Recognize a mid-step shutdown when `jobs.length > 0` and every failing job has at least one `cancelled` step, zero `failure` steps, and no timeout signal.
  - Allow this condition to trigger the existing single unchanged retry (`record.retried` in `land-recovery.ts` and `active.infraRetried` in `land-queue.ts`).
  - Keep `noteRunner()` runner-pausing scoped to pre-step `runnerFailure()` hits only, so a PR that kills its own runner mid-step costs at most one extra build and cannot pause a shared runner for other PRs.
- **Docs & tests (`docs/merge-queue.md`, `packages/land/test/`)**:
  - Document the mid-step shutdown retry rule in `docs/merge-queue.md`.
  - Add tests covering: mid-step shutdown retried once then handed back on a second failure; real step failure never retried; timed-out job never retried; mixed shutdown job + failed-step job never retried; and mid-step shutdown does not pause the runner.

## Closes

- [#2531](https://github.com/kixel-ai/quest/issues/2531)
