# [M] Decompose ci/test.ts, shell-cache.ts, and core/manifest.ts into pure testable cores

## Goal

Split Quest's CI runner and manifest monoliths—`packages/cli/src/ci/test.ts` (1,791 LOC), `packages/cli/src/ci/shell-cache.ts` (945 LOC), and `packages/core/src/manifest.ts` (1,708 LOC)—into small pure planners/reducers with narrow I/O shells, replace `manifest.ts`'s regex `selectsWorkspace()` with `simpleCommands()`, fix `checkReports()` for platform-disjoint tasks, and back `test-scheduler` and `selectsWorkspace()` with `fast-check` proofs.

Non-goals: changing public CLI flags, `quest.toml` schema, or cache wire formats.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ split `test.ts`, `shell-cache.ts`, and `manifest.ts` into pure cores once their `m0` soundness fixes land, gating via `## Required` so the refactor never collides with urgent `m0` patches (rejected: leaving `test()` as a 1,114-line mutable closure or running the split concurrently with `m0` fixes).

- **`packages/cli/src/ci/test.ts` and `packages/cli/src/ci/shell-cache.ts`:**
  - Split `test.ts` (~18 shared mutable closure variables) into `test-plan.ts` (pure diff selection, `unit_after`, fast-phase graph, setup pruning), `test-keys.ts` (`KeyMaterial` & post-run hermeticity checks), `test-scheduler.ts` (pure DAG/phase/wave/`failFast` state machine), and `test-exec.ts` (thin I/O runner).
  - Split `shell-cache.ts` into Nix derivation caching (`nix-drv-cache.ts`) and dev-shell env delta/lock capture (`shell-delta-cache.ts`).
  - Add a `fast-check` model test over `test-scheduler.ts` verifying DAG ordering, `fast`/`main` gating, single-waiter admission, and clean `failFast`/abort draining.
- **`packages/core/src/manifest.ts`:**
  - Split into `manifest-types.ts`, `manifest-parse.ts`, `manifest-validate.ts`, and `manifest-plan.ts`.
  - Replace the hand-rolled regex tokenizer in `selectsWorkspace()` (`manifest.ts:1229-1291`, which misses single-quoted `'$QUEST_CARGO_PACKAGES'` and `mbx`/`quest gate`/`time`/`xvfb-run` wrappers) with `simpleCommands()` from `@kixel-ai/quest-core/command`, and fix `checkReports()` (`manifest.ts:1303-1333`) to allow identical report paths on platform-disjoint tasks.
  - Add a `fast-check` + `shell-oracle.ts` differential test proving `selectsWorkspace()` agrees with real Cargo/Bun command invocations across quotes and wrappers.
- **Verification:** `just gate` passes with all new scheduler and differential suites green.

## Required

- [Eliminate false cache hits in quest test, JS/Cargo workspace hashing, and mise checks](/quest/m0/ci/fix-task-and-workspace-cache-soundness.md) - patches `test.ts` and `manifest.ts` before they are split
- [Fix dev-shell cache soundness holes and shellTurn thundering herd](/quest/m0/ci/fix-shell-cache-soundness-and-herd.md) - patches `shell-cache.ts` before it is split
