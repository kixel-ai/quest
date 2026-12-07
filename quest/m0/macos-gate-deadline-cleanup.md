# [S] Fix macOS gate deadline EPERM and process-group test watch hangs

## Goal

Handle macOS `EPERM` on exiting or zombie process groups in `packages/cli/src/gate.ts`'s `groupStillRuns()` so expired deadlines preserve exit `124` cleanly, and replace `fs.watch`-based `created()` calls with deterministic `pipeReceipt()` in `test/gate.test.ts`'s process-group cancellation tests so they never hang to 300 s.

Non-goals: weakening descendant-cleanup verification, broadening signal permissions to unrelated process groups, or changing `TrackedScopes` in `packages/cli/src/tracked.ts` (tracked separately in [Fix macOS TrackedScopes drain hang](/quest/m0/worktree-tracked-drain-hang.md)).

## Plan

Verified on `main` (PR #1543 fixed a separate handshake-shell bug and left both of these issues intact):

1. `packages/cli/src/gate.ts:1255-1263`: `groupStillRuns(tree, pid)` calls `process.kill(-pid, 0)` and only ignores `ESRCH`, throwing `EPERM` on macOS when remaining process-group members are exiting (`E`) or zombies (`Z`). In `test/gate.test.ts:2250-2263` (`"gate accepts a deadline before the command and passes its own 124 through"`), `runGroup` (`gate.ts:1299`) hits this `EPERM` on deadline expiry and rethrows instead of returning `124`. `signalGroup()` in `packages/cli/src/interrupt.ts:76-93` already handles macOS `EPERM` by checking `/bin/ps -A -o pgid=,stat=`.
2. `test/gate.test.ts:1366, 1373, 2292`: the `"automatic cancellation using a process group"` deadline/parent-exit tests still use `fs.watch`-based `created()` (`test/fixture.ts:325-336`) under fake timers, even though `test/fixture.ts:338` warns Bun drops directory watch events during startup and lines `1430/1468/1500/2080` in `test/gate.test.ts` already moved to `pipeReceipt()`. Missing the `exiting` file event prevents `vi.advanceTimersByTime(2_000)` (`line 1376`) from ever running, hanging to 300 s.

Implementation notes:

- Share or mirror `interrupt.ts`'s macOS `EPERM` exiting/zombie process-group verification inside `groupStillRuns()` in `packages/cli/src/gate.ts`: treat `EPERM` as exited only when `/bin/ps` confirms no live non-exiting/non-zombie members remain in `-pid` (or handle unverified cleanup with a bounded shutdown diagnostic without silently treating arbitrary `EPERM` as gone). Preserve deadline exit code `124`.
- Switch `test/gate.test.ts:1366, 1373, 2292` (inside `describe.each(...)("automatic cancellation using %s")` and the deadline test) from `created()` to `pipeReceipt()` on Unix (opening each FIFO before spawning/signalling; note `leaf.js` at `lines 1345-1346` currently writes `ready.tmp` and calls `renameSync`, which would replace a FIFO, so have the leaf write its PID directly to the FIFO and read the PID from the receipt string; keep file-based readiness on Windows where `pipeReceipt` does not apply) while keeping the owned-descendant termination assertions intact.
- Add an injected-probe unit test for `groupStillRuns` `EPERM` handling (live member vs exiting/zombie vs `ESRCH`) and verify `test/gate.test.ts` on macOS arm64.

## Closes

- [#1527](https://github.com/kixel-ai/quest/issues/1527)
