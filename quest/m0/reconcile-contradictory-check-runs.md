# [S] Reconcile contradictory GitHub CheckRuns in shared check classification

## Goal

Reconcile contradictory GitHub `CheckRun` states—where `status` remains non-`COMPLETED` (such as `IN_PROGRESS`) despite a non-null terminal `conclusion`, a non-null `completedAt`, and `checkSuite.status === "COMPLETED"`—in shared check classification (`packages/core/src/github/checks.ts` `contextOutcome()`, `packages/core/src/github/status.ts` `classifyCheck()`) and the GraphQL check queries that feed them (`packages/cli/src/land.ts`, `packages/core/src/github/status.ts`, and `packages/core/src/github/wait.ts`), so `quest-land`, `quest status`, and `quest wait` stop wedging on completed checks while preserving strict `SUCCESS`-only candidate enforcement, in-flight reruns, and missing/failed/skipped check behavior.

Non-goals: adding a new timeout beyond `OwnQueue.timeout` (`queue.timeout`), relaxing required-check policy, or adding a `packages/land`-only REST reconciliation path.

## Plan

Decided 2026-12-19 (maintainer, `/quest-import`): ✅ Reconcile contradictory CheckRuns in shared check classification and GraphQL check queries (rejected: `packages/land`-only REST reconciliation; closing or relying on the 1-hour timeout). `OwnQueue.timeout` (`queue.timeout`) already bounds candidate wait time, so no new arbitrary timeout is needed.

Observed evidence: on `kixel-ai/rind` workflow run `50423729728` (PR `#2221`), GitHub marked the workflow run and check suite `COMPLETED` with `conclusion: "SUCCESS"` and set both `completedAt` and `conclusion: "SUCCESS"` on `Queue build / Build aarch64 Linux`, while leaving that CheckRun's `status` as `IN_PROGRESS`, wedging `quest-land` for ~1 hour.

Implementation steps:
1. **Extend GraphQL CheckRun queries:** Add `completedAt` to `CONTEXTS` in `packages/cli/src/land.ts`, and add `completedAt` and `checkSuite { status }` to `stateOf()` in `packages/core/src/github/status.ts` and `landingFields()` in `packages/core/src/github/wait.ts` (matching `wait.ts`'s main check query), so every caller of `contextOutcome()` and `classifyCheck()` supplies the same terminal fields.
2. **Share completed-CheckRun detection:** In `packages/core/src/github/checks.ts`, treat a `CheckRun` as completed when `status === "COMPLETED"`, or when all three terminal signals agree on the same check run: non-empty terminal `conclusion`, non-empty `completedAt`, and `checkSuite.status === "COMPLETED"`. Reuse that helper in both `contextOutcome()` (`packages/core/src/github/checks.ts`) and `classifyCheck()` (`packages/core/src/github/status.ts`) so `check.result` reports the lowercased `conclusion` (not `"in_progress"`) whenever a CheckRun is reconciled as completed.
3. **Preserve strict candidate and rerun invariants:** Keep `packages/land/src/land.ts` `checks(..., strict = true)` enforcing `conclusion === "SUCCESS"` only on candidate commits (so reconciled `SKIPPED` or `NEUTRAL` conclusions still fail candidate checks, and reconciled `FAILURE`/`CANCELLED`/`TIMED_OUT` fail everywhere). A completed check suite alone must never satisfy a missing, failed, skipped, or newer pending/in-flight rerun check (where `checkSuite.status !== "COMPLETED"` or `conclusion`/`completedAt` is null).
4. **Tests:** Cover in `test/checks.test.ts`, `test/status.test.ts`, and `packages/land/test/`: (a) the reported contradictory tuple (`status: "IN_PROGRESS"`, `conclusion: "SUCCESS"`, non-null `completedAt`, `checkSuite.status: "COMPLETED"`) passing normal and strict candidate checks with `check.result === "success"`, (b) contradictory tuples with `FAILURE`, `SKIPPED`, and `NEUTRAL` conclusions (strict candidate failing on `SKIPPED`/`NEUTRAL`; all paths failing on `FAILURE`), (c) in-flight reruns (`checkSuite.status !== "COMPLETED"` or null `completedAt`/`conclusion`) staying `pending`, and (d) a missing required check staying `pending` even when sibling checks belong to a `COMPLETED` check suite.

## Closes

- [#2238](https://github.com/kixel-ai/quest/issues/2238)

## Related

- [Audit coordinator queue-wait dispatch](/quest/m1/audit-coordinator-queue-dispatch.md) - separates `#2238` queue wedges from coordinator dispatch pauses
