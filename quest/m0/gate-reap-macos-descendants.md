# [S] Fix macOS process-group descendant reaping in supervise and gate-signals

## Goal

Ensure `supervise()` / `reap()` reliably terminates every descendant left behind in a process group on macOS without leaking background processes, and make `gate-signals.test.ts` fail with a clear diagnostic if a descendant survives instead of hanging until the 300 s test timeout.

Non-goals: introducing systemd-scope semantics on macOS (descendants that explicitly call `setsid` to leave the process group are intentionally covered by the existing separate test in `gate-signals.test.ts`).

## Plan

- **Root cause (`packages/cli/src/sys/supervise.ts`, `packages/cli/src/sys/interrupt.ts`, `packages/cli/test/gate-signals.test.ts`)**:
  - In `supervise.ts`, `reap(leader)` builds its kill set exclusively from `session(leader, processes())` (`found.map(({ group }) => group)`), unlike the `stop` handler which always includes `pid` (`new Set([pid, ...session(pid).map(...)])`). On macOS, `processes()` shells out to `/bin/ps` (which skips `Z`/`E` states and can race with a newly forked child or exiting leader), so a single `ps` snapshot right after `/bin/sh` exits `7` can miss `sleep 1000` or fail to kill `-leader` cleanly, leaving `sleep 1000` alive while `gate-signals.test.ts:51` polls `await until(() => stopped(pid()))` with no bound.
- **Fix**:
  - In `reap(leader)` (`packages/cli/src/sys/supervise.ts`), always include `leader` itself in the groups sent `SIGKILL` (`new Set([leader, ...found.map(({ group }) => group)])`) and investigate/eliminate any macOS fork/reap race (e.g., re-probing `signalGroup(leader, 0)` / re-reaping until the group and discovered descendant groups are drained, bounded so an unkillable/foreign process fails loudly rather than hanging).
  - Verify whether `supervise()`'s `await read()` or `reap(pid)` can hang on macOS when a descendant inherits stdout/stderr pipes, and ensure any surviving pipe holder in the group is killed before waiting on stream close.
  - Add a bounded diagnostic wait (or explicit error naming whether `supervise` or `stopped(pid)` hung and printing `ps` state for the PID) in `packages/cli/test/gate-signals.test.ts` / `gate-shared.ts` without loosening assertions.
- **Verification**:
  - Reproduce/stress the test natively on macOS arm64 alongside parallel test load (without artificial CPU-load tools) and confirm repeated runs pass with zero leaked `sleep` descendants.
  - Run `just check` and `just test`.

## Hosts

- macos - reproduce and verify macOS process-group teardown natively

## Closes

- [#2695](https://github.com/kixel-ai/quest/issues/2695)
