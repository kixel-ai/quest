# [M] Migrate quest's test suite to bun test and split giant test files

## Goal

`kixel-ai/quest` runs its entire test suite (unit/integration tests, `test/live/review-sandbox.test.ts`, macOS gate tests, and native Windows `[tasks.windows]`) directly on Bun's native `bun test --parallel`, removing `vitest` and `vitest.config.ts`, exposing `--changed=<base>` for targeted local runs, and splitting the giant single-file test bottlenecks so a full parallel run finishes in ~6–8s instead of ~28.3s.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`, see the [fast-check epic](/quest/m0/fast-check/README.md)):

- ✅ Migrate from `vitest` to `bun test --parallel` and split the giant critical-path test files (`test/review.test.ts` and `test/land.test.ts`, plus `test/gate.test.ts` if it remains on the wall-clock tail) into parallel files (rejected: migrating without splitting giant files, which leaves a ~27s tail; staying on `vitest` and keeping Vite's ~2.5s startup/transform overhead).

Measured 2026-11-28 baseline (`bun run test` on Bun 1.4.4 / Vitest 5.1.0): 28.3s wall / 113.4s sum across 64 files; `test/review.test.ts` 27.3s (155 tests), `test/land.test.ts` 23.8s (141 tests), `test/gate.test.ts` 9.3s (105 tests), `test/land-watch.test.ts` 6.0s (34 tests), all other 60 files <= 4.8s.

Implementation notes:

- Replace `vitest` imports across `test/` with `bun:test`. Bun 1.4.4's `bun:test` already exports `vi.fn`, `vi.spyOn`, `vi.mock`, `vi.useFakeTimers`, `vi.useRealTimers`, `vi.advanceTimersByTime`, `vi.restoreAllMocks`, and `setSystemTime`; add a small shared test helper for `stubEnv` / `unstubAllEnvs`, `stubGlobal` / `unstubAllGlobals`, `waitFor`, and the few `vi.mocked` / `vi.hoisted` call sites.
- Move per-test setup (`test/state.ts` and `test/budget.ts`) into `bunfig.toml`'s `[test] preload`, keeping `bunfig.toml`'s `.md = "text"` loader and preserving `vitest.config.ts`'s isolated test environment (`GIT_CONFIG_GLOBAL=/dev/null`, empty `QUEST_FORGE`, `QUEST_GATE_GROUP`, `CLAUDE_CODE_SESSION_ID`, and `CODEX_THREAD_ID`).
- Preserve global leak sweeping (`test/scopes.ts` for systemd scopes and `test/fixers.ts` for detached `quest-fixer` process groups, including `SIGHUP`/`SIGINT`/`SIGTERM` handlers) in a thin Bun runner script invoked by `bun run test`, passing `--parallel` and `--no-orphans` (and forwarding extra CLI arguments like `--changed=<ref>`, `-t`, or file paths, plus `--timings` if helpful to start the slowest files first).
- Split `test/review.test.ts` and `test/land.test.ts` (and `test/gate.test.ts` if still on the tail) by coherent subsystem into multiple parallel test files so `--parallel` keeps all CPU cores busy without changing test semantics or dropping cases.
- Update `justfile` (`review-sandbox`), `quest.toml` (`[tasks.windows]`), and `.github/workflows/gate-macos.yml` (matching the split gate test files if split), and remove `vitest` and `vitest.config.ts`.

Tests: full `bun run test` passes all tests with measured before/after wall-clock timings showing the ~28.3s run cut to ~6–8s; `bun run test --changed=origin/main` runs only affected files on a single-file edit; `test/scopes.test.ts`, `test/budget.test.ts`, and `test/state.test.ts` continue to enforce isolation and leak cleanup; and `just check` and `just test` pass cleanly.
