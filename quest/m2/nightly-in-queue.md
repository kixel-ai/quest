# [M] Run the full nightly in the merge queue

## Goal

Each `main` merge-queue candidate runs every `nightly` task, skipping each task whose result the remote task cache holds for its inputs, so nightly-only breakage is caught before it merges. Before retiring the coalesced nightly, run its shared promotion reconciliation after each successful `main` landing. It uses the stock trial merge for stock repositories and the repo’s cut lookup and builder for cut-based repositories, preserving their reviewed and queued tip rules. Keep manual maintainer merge and refresh retry and alerting under `__promote__`. `weekly` tasks keep their own weekly trigger, and a `stable` queue candidate's `release-gate` checks ([stable promotion and release gate](/quest/m0/ci/release-check-target.md)) become cache hits for every task a landed `main` commit already passed with the same inputs.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan), amended 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign): ✅ the end state, "but definitely not currently". Today moq's nightly takes about 2 h and 2,100 job-minutes against a 5-minute queue run, and most of that work has no cache yet.

Decided 2026-12-17 (maintainer, `/quest-run`): ✅ gate this quest on [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) after `nightly-batch.md` landed (#2199) so it stays held until the `main`/`stable` promotion contract lands (rejected: starting now; deleting).

Start once its requirements land, then measure before switching any repository:

- Measure queue time with the cached full nightly against today's queue time, per repository, and record it in the enabling PR, as `quest context pr` asks.
- Only tasks with valid cache hits skip. Tasks that cannot be cached, such as quest's own Windows suite (`nix = false`, an unpinned toolchain), run on every candidate, so include them in the measurement; a repository whose uncached platform tasks are too slow keeps them in a coalesced nightly.
- `weekly` tasks keep their own weekly trigger after the coalesced nightly retires, so their coverage never lapses.
- `stable` queue candidates keep running `release-gate`; reuse comes only through the task cache, per task and input digest, never by trusting another commit's verdict.

## Required

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - establishes the `main`/`stable` promotion and `release-gate` contract before retiring the coalesced nightly
