# [M] Requeue transient infra/cache failures once and quote only the failing step in land handbacks

## Goal

Stop `quest-land` from burning LLM fixer rounds or dropping PRs on transient runner/cache infrastructure failures (observed in 24/100 merge-queue failures downstream in `moq-dev/moq.pro`: binary-cache HTTP 401/5xx, remote build proxy drops, and runner temp-directory collisions) and stop handback comments from quoting trailing `if: always()` telemetry/cleanup steps instead of the failing step's log.

Non-goals: retrying code/test failures, invalidating or bypassing review attestation on retry, or penalizing runner health for upstream binary-cache or build-proxy errors.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` downstream reliability audit): ✅ slice `jobBlocks()` handback excerpts (`packages/land/src/land-watch.ts:856`) to the failing step AND allow 1 unchanged retry (`infraRetried` / `record.retried`) on an explicit workflow transient-infra marker plus tightly scoped binary-cache, remote-build-proxy, and runner temp-directory collision signatures (rejected: explicit marker only without cache/proxy signatures; failing-step excerpts only without transient infra requeue).

Implementation:

- **Failing-step log slicing in handbacks (`packages/land/src/land-watch.ts:856`, `packages/land/src/land-daemon.ts`)**:
  - Add a helper that extracts the failing step's log section from a job's raw log using `job.step` and GitHub Actions step/group markers (`##[group]Run ...` / step boundaries), stopping before subsequent `if: always()` / `Post ...` / `Complete job` steps; fall back to context ending at the last `##[error]` line (or the full job tail if no step boundary or error marker exists).
  - Use the failing-step slice in `jobBlocks()` (`packages/land/src/land-watch.ts:856`) before calling `excerpt(..., share)` so handback comments surface the actual failing step rather than trailing telemetry/cleanup output.
- **Transient infra/cache classification & bounded 1-retry requeue (`packages/land/src/land-watch-flaky.ts`, `packages/land/src/land-queue.ts:952`, `packages/land/src/land-recovery.ts:225`)**:
  - Add `transientInfraFailure(jobs)` in `packages/land/src/land-watch-flaky.ts`, kept separate from `runnerFailure(jobs)` (which records faults against the runner's health) so upstream cache/proxy blips never falsely quarantine healthy runners.
  - Match only when *every* failing job's failing-step log contains either:
    1. An explicit workflow-emitted marker line (documented format, e.g. `QUEST_TRANSIENT_INFRA: <reason>`), or
    2. A tightly scoped infrastructure signature: binary-cache HTTP 401/502/503/504 / Nix substituter transport failure, remote build proxy connection/transport drop, or runner temporary-directory collision (never matching ordinary compiler/test failures).
  - Wire `transientInfraFailure(jobs)` into both:
    - Multi-PR candidate failure handling in `packages/land/src/land-queue.ts:952` (`reason === "failed_checks" && !active.infraRetried`), retrying the candidate intact at most once without bisecting.
    - Single-PR recovery in `packages/land/src/land-recovery.ts:225` (alongside `runner?.failure ?? runnerShutdown(removal.jobs)`), retrying once with bounded backoff when `!record.retried` without invoking an LLM fixer, invalidating review status, or penalizing runner health.
- **Tests & docs (`packages/land/test/`, `docs/`)**:
  - Add unit tests covering: failing-step log extraction when `if: always()` telemetry/cleanup steps follow the failure, fallback when step boundaries are absent, explicit workflow marker matching, binary-cache 401/5xx / build-proxy drop / runner temp-dir collision matching, cap at 1 unchanged retry (second failure hands back cleanly), refusal to retry when any job in the batch failed on code/tests, and confirmation that transient cache/proxy retries do not record a runner fault.
  - Document the explicit workflow transient-infra marker line for downstream workflows.
- **Verification**: `just check` and `just test`.

## Closes

- [#2557](https://github.com/kixel-ai/quest/issues/2557)
