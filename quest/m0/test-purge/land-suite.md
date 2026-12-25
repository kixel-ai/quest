# [S] Consolidate redundant git-repo batch, bisect, and epic tests in packages/land

## Goal

Eliminate redundant multi-PR git-repo test matrices, duplicate epic-cascade tests, and pure check-rollup duplicates across `packages/land/test/` so `@kixel-ai/quest-land` cuts its critical-path wall time (27.5s baseline) and worker CPU without losing any empirically verified queue, recovery, fixer, handback, merge-admission, or epic-pruning safety signal.

Non-goals: altering `packages/land/src/` production queue or watcher logic; removing any recovery, fixer/handback state-machine, queue-drop, or takeover-guard test in `land-watch.test.ts` (`12` fleet `srcBug` catches), any unique recovery/bisect scenario in `land-queue-4.test.ts`, any required-workflow/app-pinning/pagination admission check in `land.test.ts`, or `prune_empty_epics` default-off/PR-cannot-opt-in guards.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day CI + 7-host transcript audit):

- **Full purge across `packages/land/test/`.** ✅ Trim redundant cartesian git-repo matrices and pure unit-covered duplicates while preserving every unique queue, admission, epic-pruning opt-in, and recovery/handback behavior (rejected: deferring trims).

Implementation:

- **Consolidate `packages/land/test/land-queue-4.test.ts` (27.36s = 99% of `quest-land` wall) + `land-queue-3.test.ts` (15.6s) into one file**:
  - Delete the 6× 8-PR backlog `test.each` matrix at the top of `land-queue-4.test.ts` (~19s, 9.04s single test, duplicating `land-queue-3.test.ts`'s batch-and-bisect checks).
  - Narrow `land-queue-3.test.ts`'s `test.each([4, 8])` clean-batch and bisect matrices to 1 clean batch-of-4 + 1 bisect batch-of-4 + 1 bisect batch-of-8.
  - **Keep** every remaining unique single-scenario test from `land-queue-4.test.ts`: `"a flaky failure bisects, and every suspect lands with none dropped"`, `"suspects build before later picks, which land in pick order once the bisection ends"`, `"a runner that fails before the candidate's code runs gets one intact retry with new commits, then a bisection"`, `"a timed-out batch is bisected, and a timed-out pick alone is dropped"`, `"a pick conflicting with the base is dropped, and one conflicting only with an earlier pick waits"`, `"a member leaving mid-build rebuilds the rest, and a check newly required mid-build must pass on the tip"`, `"a skipped rerun of a required check fails the candidate though an earlier run succeeded"`, plus 1 representative `"a required check that concluded ... on the candidate drops the pick, leaving the base"` case and 1 `"each epic pick passes the workflow before a later ... pick"` case.
- **Trim `packages/land/test/land-epics.test.ts`** (235L, 8.8s):
  - **Protect** `"off by default, and a PR's own quest.toml cannot turn it on"`, `"a README malformed as staged stays for quest check in a batch and a recovery merge alike"`, `"merging the base into a dropped PR removes the epic the base's finish emptied"`, and 1 opt-in order of `"a base opting in removes the epic its sibling PRs empty, finishing ..."` (either keep `land-epics.test.ts` trimmed to these 4 tests or fold them into the consolidated queue file).
  - Delete ONLY the pure `emptiedEpics` cascade/prerequisite/child permutations already unit-tested in `packages/cli/test/move.test.ts` (`describe("emptiedEpics")`): `"a linked milestone with an open prerequisite remains required"`, `"a nested cascade removes each emptied level up to the milestone"`, `"an epic whose only prerequisite is another emptied epic goes with it"`, and `"a child another pick added, or a sized README, keeps the epic"`, plus extra completion-order repeats of `"a base opting in removes the epic its sibling PRs empty..."`.
- **Trim `packages/land/test/land-queue-sync.test.ts`** (21.9s, 33 full git-repo queue runs; 0 CI fails, 0 `srcBug`):
  - Replace the cartesian git-repo matrices (`test.each` squash-classification matrix, `test.each(refusals)` × before/after timing matrix, and `describe("recovery of a dropped sync pull request")` branch × kind loops) with direct 0ms unit tests on the pure classification/refusal predicates plus 1 representative end-to-end case per distinct path (keeping `"ends the batch ahead of it, lands alone, and leaves every ordinary and release pick a squash"`, `"reads the branch names from the base's quest.toml, never the pull request's"`, `"keeps both parents when a lost push is pushed again and a restart resumes the landing"`, `"asks for a workflows token when only the second parent's history changes one"`, and `"a fork deleted since hands back instead of pushing to the base repository"`).
- **Trim `packages/land/test/land-watch.test.ts`** (3,284L):
  - **Protect** all core recovery, fixer/handback state-machine, queue-drop, takeover-guard, and red-suite tests (`12` fleet `srcBug` sessions, #1 in repo), including the hand-back cases of `"a failed build's emptied grouping epic (${kind}) is ${success ? "requeued" : "handed back"}"` (repaired merge with another finding or bad `quest.toml`) plus 1 requeue case.
  - Delete `"a legacy removal cannot requeue a pick on startup"`, collapse only the redundant requeue permutations inside the emptied-epic loop whose cascade logic is already unit-tested in `packages/cli/test/move.test.ts`, and deduplicate repeated fixture boilerplate.
- **Trim remaining queue & check-rollup duplicates**:
  - `packages/land/test/land.test.ts`: **protect** all branch-rule, required-workflow, app-pinning, and pagination merge-admission tests (`"reads every page of a head's checks"`, `"refuses a required workflow from a repository it cannot read"`, `"counts every job of a required workflow, and waits on one nothing reports"`, `"counts a required check only from the app its rule names"`). Delete ONLY `"drops a cancelled check once a newer run of its workflow exists, even one with no checks yet"` and `"counts only a required check's latest run from its app"` (both covered at 0ms by `packages/github/test/checks.test.ts`).
  - `packages/land/test/land-queue-1.test.ts` and `land-queue-2.test.ts`: **protect** CI-verified and `srcBug` core invariants (including `"refuses a queue state an older daemon left, naming the file to remove"` while that state validation remains); trim only duplicate multi-repo setups whose exact behavior another test in the same file already exercises.
  - `packages/land/test/land-queue-5.test.ts`: delete `"the public CLI no longer has a land command"`; keep all candidate-only check, workflow-token, and branch-replacement tests.
  - `packages/land/test/land-queue-heads.test.ts`: consolidate redundant head-resolution permutations without dropping distinct branch/rebase cases.
- **Keep untouched**: `land-alerts.test.ts`, `land-events.test.ts`, `land-generated.test.ts`, `land-output.test.ts`, `land-prune.test.ts`.
- Verification: `just check`, `just test` (and confirm `bun run --cwd packages/land test` passes cleanly).
