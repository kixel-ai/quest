# [XS] Guard automatic flaky-disable PRs in quest land to the merge branch only

## Goal

Restrict automatic flaky-disable PR creation in `packages/cli/src/land-watch-fix.ts` and `packages/cli/src/land-watch-flaky.ts` so it only triggers when the merge-queue base is the repository's `merge` branch (`main`), never `stable` (or any non-`merge` branch). Repeated flakes on `stable` hand back with diagnosis for a fix or revert rather than auto-opening a test-disable PR against `stable`.

Non-goals: automated red-suite quest filing for `stable` refusals (owned by [red-suites.md](/quest/m1/red-suites.md)) or `kixel-ai/rind` `stable` rollout (owned by [spike-stable-release-plz.md](/quest/m0/ci/spike-stable-release-plz.md)).

## Plan

Split 2026-12-10 from [spike-stable-release-plz.md](/quest/m0/ci/spike-stable-release-plz.md) so this required `kixel-ai/quest` CLI guard is tracked explicitly and lands ahead of enabling any `stable` merge queue (verified absent in `packages/cli/src/land-watch-flaky.ts:210-260`).

- Guard flaky-disable PR filing on queue base matching the configured `merge` branch (`main`), preserving diagnosis hand-back on `stable`.
- Tests: unit/regression test in `test/land-watch.test.ts` proving repeated `flaky` verdicts on `stable` never open an automatic flaky-disable PR against `stable` while `main` retains existing behavior.

## Related

- [Spike main/stable promotion on rind](/quest/m0/ci/spike-stable-release-plz.md) - requires this guard before enabling `rind`'s `stable` merge queue
- [File first-milestone quests for red nightly suites and release checks](/quest/m1/red-suites.md) - files `stable` flaky refusals under `quest/<first>/red/` without auto-disabling tests
