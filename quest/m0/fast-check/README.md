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

Both children have landed. Measured 2026-11-29 on a busy Linux host (load 9-18): `just check` or `just test` after a `quest/`-only edit takes 0.1-3s and a second run hits the task cache on every task, but a full uncached `just gate --all --no-cache` took 76s wall (`test` 76s, `lifecycle-bin` 61s, both gated behind the host's load; `test` alone took 32s on a quieter run). This epic completes once a measurement on an idle host confirms the ~6-10s full uncached target, or the remaining time is split or cut.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - `quest run` and `quest.toml` dogfooding
- [Cut the rest of quest worktree startup and re-measure Nix shell entry](/quest/m0/dev-loop-startup.md) - the remaining `quest worktree` startup cuts, plus a Nix shell re-measurement
