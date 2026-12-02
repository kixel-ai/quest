# [XS] Fail exit-0 quest run tasks whose JUnit report records a failed test

## Goal

Any `quest run` task that exits 0 while declaring a `junit.xml` report containing a terminal test failure or error fails the task, preserves the report for diagnosis, names the failing testcase, skips dependent tasks, and is neither cached nor replayed as a pass.

Non-goals: rejecting passed retries (`flakyFailure` / `flakyError`) or altering report collection on nonzero-exit tasks.

## Plan

Introduced by [kixel-ai/quest#990](https://github.com/kixel-ai/quest/pull/990): `junitProblem` in `packages/cli/src/reports.ts` validates XML structure only, and `packages/cli/src/run.ts` treats process exit code 0 as a pass. A wrapper script or runner that masks an exit code while writing `<testcase name="broken"><failure/></testcase>` therefore passes CI, runs downstream consumers, and caches a failing JUnit XML as a pass (poisoning flake tables if uploaded).

- Keep `reportProblem` accepting `<failure>`/`<error>` as valid JUnit syntax so failed tasks still copy valid reports to `--report`.
- Add a helper in `packages/cli/src/reports.ts` (matching `packages/web/src/junit.ts`'s `FAILED` tags: `failure`, `error`, `rerunFailure`, `rerunError`, while ignoring `skipped`, `flakyFailure`, and `flakyError`) that returns the failing testcase names in a JUnit report.
- In `packages/cli/src/run.ts`, when a task exits 0 and declares `junit`, inspect the validated JUnit XML before recording a pass or writing to the task cache: if any testcase has a terminal failure/error, mark the task failed (printing the failing testcase name), preserve the report under `--report`, skip dependent tasks, and do not write a cache pass. Apply across all tiers, not only `gate`.
- Apply the same JUnit failure verdict before accepting a cached pass on cache hit (local or remote): if a pre-upgrade cached pass carries a JUnit report with terminal failures or errors, treat it as a cache miss rather than replaying a false green.

Tests: `quest run` fixture with an exit-0 task writing `<failure/>` fails, names the failing testcase, preserves the JUnit report, skips its dependent consumer, and is not cached on a repeat run with caching on; a pre-populated cached pass containing a JUnit `<failure/>` is rejected as a cache miss rather than replayed as green; exit-0 task with a green report passes and caches; exit-0 task with a recovered retry (`flakyFailure` only) passes; nonzero-exit task with a green report still fails.

## Closes

- [#1207](https://github.com/kixel-ai/quest/issues/1207)
