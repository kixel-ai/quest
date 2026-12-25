# [L] Run review fakes in-process, split CLI and land straggler suites, and trim git hook and clock waits

## Goal

Cut `packages/cli` and `packages/land` test wall time from ~33–35 s each down to ~6–10 s and cut total CPU work by ~2x–3x by replacing hundreds of real `bun` subprocess spawns in `review*.test.ts` with an injectable in-process transport, splitting the 6 serial mega-test files across parallel workers, removing real-clock 2 s cancellation sleeps in unit tests, and making `land-shared.ts`'s git hooks and `quest resolve` shim lightweight.

Non-goals: dropping real subprocess/signal/process-group coverage (dedicated `review-process.test.ts` and supervision tests retain real child-process checks), weakening `packages/test-support`'s CPU budgets, or duplicating test-isolation fixes already landed in [kixel-ai/quest#2518](https://github.com/kixel-ai/quest/pull/2518), [kixel-ai/quest#2519](https://github.com/kixel-ai/quest/pull/2519), [kixel-ai/quest#2525](https://github.com/kixel-ai/quest/pull/2525), or [kixel-ai/quest#2526](https://github.com/kixel-ai/quest/pull/2526).

## Plan

Decided 2026-12-25 (maintainer authorization, inner-loop audit): ✅ inject a process transport at `packages/cli/src/review/process.ts` so review unit tests run fake harness responses in-process while keeping real subprocess/signal/sandbox tests in `review-process.test.ts`, split the 6 worst serial test files into parallel-friendly suites, make `CANCEL_GRACE` injectable in unit tests, and make `land-shared.ts`'s `reference-transaction` hook opt-in with a minimal `quest resolve` shim (rejected: keeping subprocess fake scripts for every review orchestration test; raising worker counts to brute-force serial 33 s files).

Measured stragglers on 32 cores:
- `packages/cli` (33.1 s wall, 234.9 s CPU sum across 79 files): `test.test.ts` (33.0 s, 97 tests), `review-forks.test.ts` (30.3 s, 46 tests), `review-rounds.test.ts` (30.1 s, 33 tests), `gate.test.ts` (18.2 s, 91 tests). All 7 `review*.test.ts` files (~100 s+ CPU) spawn 6–10 real `bun` child processes per test via `packages/cli/test/review-fakes.ts`; `test.test.ts` (3.1 s) and `gate.test.ts` (2.4 s) wait on real-clock `CANCEL_GRACE = 2_000 ms`.
- `packages/land` (12.6–34.7 s wall, 213.7 s CPU sum across 16 files): `land-watch.test.ts` (34.7 s, 83 tests), `land-queue-1.test.ts` (34.6 s, 45 tests), `land-queue-3.test.ts` (26.6 s, 12 tests). `packages/land/test/land-shared.ts:127-132` installs a `/bin/sh` `reference-transaction` hook on every repo even when tests never read `ref-log`, and `questOnPath()` (`land-shared.ts:44-51`) spawns full `bun packages/cli/src/bin.ts` (~159 ms) on every `quest resolve` merge-driver call.

Implementation:

- **Injectable process transport for review tests (`packages/cli/src/review/{process,runner,review}.ts`, `packages/cli/test/review-fakes.ts`)**:
  - Extract a narrow transport interface matching `process.run()` (`argv`, `cwd`, `env`, `stdin`, `reader`, `signal` -> `{ code, signal, stderr, forwarded }`) and thread it through `runner.ts` / `review.ts` (defaulting to the real `process.run` in production).
  - Add an in-process fake transport in `packages/cli/test/review-fakes.ts` that invokes typed TypeScript handlers directly (streaming stdout lines to `reader`, supporting aborts, timeouts, exit codes, and stderr tails) without writing temp executable scripts or spawning `bun` per reviewer turn.
  - Migrate review orchestration tests (`review-forks.test.ts`, `review-rounds.test.ts`, `review-record.test.ts`, `review-seats.test.ts`, etc.) onto the in-process transport, while keeping real child-process, signal-forwarding, process-group reaping, `ENOENT`/`E2BIG`, and PATH-isolation tests running real subprocesses in `packages/cli/test/review-process.test.ts` (and `test/live/`).
- **Split serial straggler test files across parallel workers**:
  - Split `packages/cli/test/test.test.ts` by concern (selection/filtering, caching/digests, dev-shell/env, execution/cancellation) so no single worker holds 97 sequential tests.
  - Split `packages/cli/test/review-forks.test.ts`, `packages/cli/test/review-rounds.test.ts`, and `packages/cli/test/gate.test.ts` along natural domain boundaries so every file finishes well under 10 s.
  - Split `packages/land/test/land-watch.test.ts` (83 tests) and `packages/land/test/land-queue-1.test.ts` (45 tests) by feature domain (e.g., watch lifecycle/locks vs permissions/polling vs recovery; queue ordering/batching vs conflict/requeue) to break the 35 s serial tail.
- **Injectable `CANCEL_GRACE` in unit tests (`packages/cli/src/sys/supervise.ts`, `packages/cli/src/ci/test.ts`)**:
  - Allow passing a short grace duration (e.g. 50–100 ms) into `supervise()` and `test.ts` cancellation options (defaulting to `CANCEL_GRACE = 2_000` in production) so unit tests exercising SIGINT/SIGTERM/fail-fast escalation verify real escalation behavior without sleeping 2 s per test case.
- **Trim `packages/land/test/land-shared.ts` per-test subprocess overhead**:
  - Make `Forge`'s `/bin/sh` `reference-transaction` hook opt-in (enabled only by tests that call `refLog()` / assert ref ordering) instead of firing `/bin/sh` on every git ref update across all 16 land test files.
  - Replace `questOnPath()`'s full `packages/cli/src/bin.ts` startup wrapper with a minimal Bun entrypoint that imports only the `resolve` command handler (`packages/cli/src/quest/resolve.ts` / `commands/quest`), cutting per-merge-driver cold startup from ~159 ms to ~30 ms while keeping one dedicated test exercising the full CLI `bin.ts` invocation.
- **Verification**:
  - Measure per-package wall time and slowest test file before/after for `packages/cli` and `packages/land`, confirm zero regressions in `review-process.test.ts` and `just check && just test`.

## Related

- [kixel-ai/quest#2518](https://github.com/kixel-ai/quest/pull/2518) - prior test-runner isolation work
- [kixel-ai/quest#2519](https://github.com/kixel-ai/quest/pull/2519) - prior test-runner isolation work
- [kixel-ai/quest#2525](https://github.com/kixel-ai/quest/pull/2525) - prior test-runner isolation work
- [kixel-ai/quest#2526](https://github.com/kixel-ai/quest/pull/2526) - prior test-runner isolation work
- [Schedule quest test gate admission in-process with dynamic worker budgets and shell-env reuse](/quest/m0/inner-loop/test-gate-scheduling-and-worker-budget.md) - complementary cross-package scheduling and worker budget
