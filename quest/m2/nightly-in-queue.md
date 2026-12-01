# [M] Run the full nightly in the merge queue

## Goal

Each `main` merge-queue candidate runs every `nightly` task, skipping each task whose result the remote task cache holds for its inputs, so nightly-only breakage is caught before it merges. Before retiring the separate coalesced nightly, move Promotion PR reconciliation (still manual maintainer merge only) onto every successful `main` merge-queue landing: run exact tip-tree equality and the decisive trial merge (`git merge-tree --write-tree stable main` against `stable^{tree}`), advancing `quest-sync/main-to-stable` and ensuring the Promotion PR is open when it conflicts or differs, and closing any stale open Promotion PR (with retry/alerting under `__promote__` on failure) when the trial merge is a no-op (such as after a revert). `weekly` tasks keep their own weekly trigger, and a `stable` queue candidate's `release-gate` checks ([stable promotion and release gate](/quest/m0/ci/release-check-target.md)) become cache hits for every task a landed `main` commit already passed with the same inputs.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan), amended 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign): ✅ the end state, "but definitely not currently". Today moq's nightly takes about 2 h and 2,100 job-minutes against a 5-minute queue run, and most of that work has no cache yet.

Start once its requirements land, then measure before switching any repository:

- Measure queue time with the cached full nightly against today's queue time, per repository, and record it in the enabling PR, as `quest context pr` asks.
- Only tasks with valid cache hits skip. Tasks that cannot be cached, such as quest's own Windows suite (`nix = false`, an unpinned toolchain), run on every candidate, so include them in the measurement; a repository whose uncached platform tasks are too slow keeps them in a coalesced nightly.
- `weekly` tasks keep their own weekly trigger after the coalesced nightly retires, so their coverage never lapses.
- `stable` queue candidates keep running `release-gate` (plus `quest check --release` on `main -> stable` promotions, or the bump-only fast path for stock `release-plz` PRs on `stable`); reuse comes only through the task cache, per task and input digest, never by trusting another commit's verdict.

## Required

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - cached passes are what make the full suite affordable per candidate
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - the nightly this folds in, and the data on how much of it a batch changes
