# [M] Run the full nightly in the merge queue

## Goal

Each `main` merge-queue candidate runs every `nightly` task, with the remote task cache skipping every task whose inputs did not change, so nightly-only breakage is caught before it merges. The separate coalesced nightly retires, and the `release` queue reuses the candidates' passes.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan): ✅ the end state, "but definitely not currently". Today moq's nightly takes about 2 h and 2,100 job-minutes against a 5-minute queue run, and most of that work has no cache yet.

Start only once both are true, then measure before switching any repository:

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) serves cached passes to queue candidates.
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) has run long enough to show what share of each nightly's tasks a typical batch actually changes.

The measurement decides each repository's switch: queue time with the cached full nightly against the queue time it has today. Record it in the enabling PR, as `quest context pr` asks.

## Parked

- until task-cache-remote and nightly-release land - the queue cost is unknowable without cached nightly tasks

## Required

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - the nightly this folds in and the data to size it
