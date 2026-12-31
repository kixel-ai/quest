# [M] Lift land-queue, land-recovery, and land-watch into a pure state machine and model check

## Goal

Fix the verified runner-pause, batch-timeout, crash-restore, and GitHub-queue watcher bugs in `packages/land/src/` (`land-queue-kernel.ts`, `land-queue.ts`, `land-recovery.ts`, `land-watch.ts`), and replace the thin 93-LOC `land-queue-kernel.ts` + 2-edge shadow model in `packages/land/test/land-model.test.ts` with a pure `(state, event) => { state, effects }` transition reducer driven directly by exhaustive model checks and `fast-check` property tests.

Non-goals: dead-code deletion of retired compat layers (tracked in `/quest/m1/slim-quest/prune-review-and-land-after-refactors.md`), or changing GitHub Actions queue workflows.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ lift the real queue, landing/restore, recovery, and watch state transitions into a pure effectful state machine so `land-model.test.ts` checks production transitions instead of a hand-translated shadow model (rejected: keeping imperative async methods interleaved with ad-hoc `this.save()` calls and unpersisted in-memory Sets).

- **Fix concrete bugs in `land-queue-kernel.ts`, `land-queue.ts`, and `land-watch.ts`:**
  - `land-queue-kernel.ts:60-87` (`noteFault`): require `Date.parse(last.at) > Date.parse(health.paused.since)` (stopping a single post-pause fault from renewing a 30-minute pause), scope `health.paused.since` to `health.paused.runner === runner` (stopping cross-runner suppression), and require `now - Date.parse(at) <= RUNNER_PAUSE` on the incoming fault (fixing the baked-in bug at `land-model.test.ts:397`).
  - `land-queue.ts:1032-1041` (`fail`): align `NOT_STARTED` timeout handling and `transientInfraFailure` cooldown (`IDLE_DELAY`) with `land-recovery.ts:212-221` so offline runners do not trigger `O(log N)` batch bisects and transient outages do not burn the single retry in 1 second.
  - `land-queue.ts:1219-1309,1859-1873` (`restoreHeads`, `ownPass`): persist ended/quarantined member state in `queue.json` instead of in-memory `own.ended` so a partial-restore restart never overwrites a quarantined PR's `restore_refused` check with `"Left the queue"` or emits duplicate drop telemetry.
  - `land-queue.ts:730-736,1107-1114` (`assemble`, `shows`): scan nested `*/quest/` trees for emptied-epic checks (matching `questFolder`), return `false` in `shows()` when `pull.state !== "OPEN"`, and retry when `commits.nodes` is transiently empty after a force-push.
  - `land-watch.ts:238,368-414,540-641,1185-1197` (`enqueueArmed`, `pickEnds`, `dequeueSignaled`, `observeQueue`): enforce `changes_requested`, `maintainer_wait`, `caused_by`, and late signals in `pickEnds`/`enqueueArmed`, and paginate `observeQueue()` removals past the first 20.
- **Extract pure `(state, event) => { state, effects }` reducer and upgrade `land-model.test.ts`:**
  - Move batch assembly (`singletons`, `emptied`, `preflight`), 7-step landing/head-move/restore/quarantine/settle/resume, lost-push retries, and removal recovery transitions into pure functions executed by a thin async effect interpreter.
  - Update `packages/land/test/land-model.test.ts` to drive the actual production reducer across partial multi-PR head moves, crashes/restarts mid-restore, `requeue()` transient failures, already-paused `RunnerHealth` across multiple runners, `singletons()`, `emptied` splits, `NOT_STARTED` timeouts, and `land-watch.ts` `SETTLE`/`UNLISTED`/`unsaid` recovery.
- **Verification:** `just gate` passes with zero regressions in `land-model.test.ts` and all `packages/land/test/` suites.

## Required

- [Close PR policy, landing recovery, and body governance gate bypasses](/quest/m0/close-pr-policy-and-land-recovery-gates.md) - closes the policy and recovery gate bypasses before lifting them into the pure reducer

## Related

- [Prune superseded review and land layers after the active refactor wave](/quest/m1/slim-quest/prune-review-and-land-after-refactors.md) - complementary dead-code pruning pass
