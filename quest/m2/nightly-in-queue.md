# [M] Run the full nightly in the merge queue

## Goal

Each `main` merge-queue candidate runs every `nightly` task, skipping each task whose result the remote task cache holds for its inputs, so nightly-only breakage is caught before it merges. The separate coalesced nightly retires; a release, whether a `release` queue candidate or a direct cut, uses the full-nightly verdict the queue attached to the exact `main` commit it ships, or runs one on its own candidate when no `main` commit has its tree.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan): ✅ the end state, "but definitely not currently". Today moq's nightly takes about 2 h and 2,100 job-minutes against a 5-minute queue run, and most of that work has no cache yet.

Start once its requirements land, then measure before switching any repository:

- Measure queue time with the cached full nightly against today's queue time, per repository, and record it in the enabling PR, as `quest context pr` asks.
- Only tasks with valid cache hits skip. Tasks that cannot be cached, such as quest's own Windows suite (`nix = false`, an unpinned toolchain), run on every candidate, so include them in the measurement; a repository whose uncached platform tasks are too slow keeps them in a coalesced nightly.
- Once the scheduled nightly retires, nightly-green and daily cuts read the queue's verdict on each landed commit instead of scheduled runs, so newer commits stay releasable.
- A `release` candidate reuses a landed `main` commit's verdict only when the trees match and that commit has a passing full-nightly verdict. Otherwise, such as a backport's tree that no `main` commit has, or a commit that landed before the queue recorded verdicts, the `release` queue runs the required nightly tasks on the candidate itself, through the same cache.

## Required

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - cached passes are what make the full suite affordable per candidate
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - the nightly this folds in, and the data on how much of it a batch changes
