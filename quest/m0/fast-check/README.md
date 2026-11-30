# [S] Speed up kixel-ai/quest's check and test loop

## Goal

Cut `kixel-ai/quest`'s local and merge-queue `just check` and `just test` loop from ~43s sequential (measured 2026-11-28: `just check` 3.9s, `just test` 38.7s) to ~1–3s on unrelated or single-area edits and ~6–10s on full uncached runs, by migrating the test suite to `bun test --parallel`, splitting its giant single-file test bottlenecks, and adopting granular parallel `quest.toml` gate tasks across both local `just` wrappers and `.github/workflows/queue-build.yml`.

Non-goals: dropping test coverage or removing the compiled-binary lifecycle check from local or merge-queue verification.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`, follow-up from [kixel-ai/kixel.quest#287](https://github.com/kixel-ai/kixel.quest/pull/287)):

- ✅ **Milestone `m0`:** slow checks and tests drag every PR, review round, and merge-queue build on `kixel-ai/quest` today, and adopting `quest.toml` here dogfoods `quest run --tier gate` on Quest itself.
- ✅ **Test runner and critical path:** migrate from `vitest` to Bun 1.4.4's native `bun test --parallel` (deleting `vitest`, unlocking native `--changed=<base>`, `--timings`, and `--no-orphans`) AND split the giant critical-path test files (`test/review.test.ts` at 27.3s and `test/land.test.ts` at 23.8s, out of a 28.3s wall-clock run) into parallel files (rejected: `bun test` without splitting giant files; staying on `vitest` and splitting giant files; dropping compiled-binary `lifecycle-check` from default local `just test`).
- ✅ **`quest.toml` integration:** adopt full `quest.toml` gate tasks in both local `just check`/`just test` wrappers (via `bun run --silent quest run`) and `.github/workflows/queue-build.yml` (rejected: local `just` only with unrouted `--all` in `queue-build.yml`; bespoke diff-routing scripts in `justfile`/`scripts/`).

Baseline measured 2026-11-28 on Linux:

- `just check` (~3.9s sequential): `prettier --check .` 3,001ms; 3× `tsc` 412ms; `shellcheck` 199ms; `quest check` + examples 224ms; `zizmor`/`actionlint`/`nixfmt`/`shfmt` 77ms.
- `just test` (~38.7s sequential): `bun run test` (vitest, 64 files) 28,255ms (`test/review.test.ts` 27.3s, `test/land.test.ts` 23.8s, `test/gate.test.ts` 9.3s, all other 61 files <= 6.0s); `lifecycle-check.sh dist/quest.js` 4,305ms; `bun run compile` 1,048ms; `lifecycle-check.sh dist/quest` 4,156ms; shell script tests 964ms.

Both children have landed. Measured 2026-11-29 on Linux, 32 cores, with no idle host to be had: `nixos` (the merge-queue runner, where these ran) stayed at load 10-43, `fedora` and `desktop` at 15-38, and `mini` (15 cores) at 44, so each figure below carries the 1-minute load average before the run.

- Cached: `just check` or `just test` after a `quest/`-only edit takes 0.1-3s and a second run hits the task cache on every task. The ~1-3s goal is met.
- Full uncached `just gate --all --no-cache`, 11 tasks in parallel: 61s wall at load 17.6 (`test` 55s, `lifecycle-js` 61s, `lifecycle-bin` 52s, `shell-tests` 50s; each includes its wait in `quest gate`'s CPU queue), 2m40 user + 2m31 sys.
- `bun run test` alone: 32s wall at load 13.8 (2m14 user + 2m25 sys, 2055 tests, 79 files), 35-71s at load 10-17 on other runs. Its sys time is high (a single `test/review.test.ts` run measures 6s user + 9s sys and 3.5k `execve`s, under strace); the cause is unprofiled.
- Per file at load 14-25 with 32 workers: `test/review-forks.test.ts` 32s, `test/review-rounds.test.ts` 22s, `test/land-fixer.test.ts` 17s, `test/review.test.ts` 15s, `test/gate.test.ts` 13s, then 20 files at 10-13s.
- Compiled lifecycle alone: 32s wall at load 40 (8s CPU); the bundle's lifecycle alone: 7s wall at load 24 (9s CPU).

The suite costs ~270 CPU-seconds, so the 6-10s target needs 27-45 fully idle cores plus perfect balance: no host here is ever that idle, so it can be neither confirmed nor refuted. Ignoring queueing, the slowest test files are the floor (`test/review-forks.test.ts`, `test/review-rounds.test.ts`).

## Waiting

- Maintainer: the full uncached run cannot be measured on an idle host (every host stays at 15-44 load), and ~270 CPU-seconds of tests cannot finish in 6-10s on 32 cores. How should this epic complete?
  - Cut the full-uncached target to the measured 30-60s and delete the epic (Recommended) - the cached path (0.1-3s), the ~1-3s goal that every edit hits, is met, and a 6-10s uncached run is unmeasurable on shared hosts.
  - Split a new quest to cut the suite's CPU (the spawn-heavy `test/review-forks.test.ts`, `test/review-rounds.test.ts`, and `test/land-fixer.test.ts` fixtures) - it keeps the 6-10s target but trades test changes for a speedup the merge queue rarely needs, since it caches per task.
  - Keep the epic open until a quiet window (such as `nixos` when no queue is running) allows a re-measure - it costs a blocked epic with no change in the work.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - `quest run` and `quest.toml` dogfooding
