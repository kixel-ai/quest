# [S] Fix fast-exit subprocess close-listener race in quest review

## Goal

Eliminate the subprocess-exit hang race in `packages/cli/src/review.ts`'s `run()` (and harden `test/review-fakes.ts` handshake/env cleanup) so fast-exiting reviewer CLI invocations can never miss their `close` event and hang `quest review` or `test/review-rounds.test.ts` to 300 s.

Non-goals: raising the 300 s suite timeout or loosening the outage/cancellation assertions in `test/review-rounds.test.ts`.

## Plan

Verified on `main`:

- `packages/cli/src/review.ts:2243, 2298` spawns reviewer CLI commands (`codex`, `claude`, `agy`, login/auth checks) with `node:child_process.spawn` and attaches `child.once("close", ...)` 55 lines later instead of using `spawnPiped` (`Bun.spawn`), even though `remoteGit` in the same file (`review.ts:3112-3113`) already documents that fast-exiting subprocesses on macOS/Bun can exit inside `node:child_process.spawn()` before a late `close` listener attaches, leaving the Promise unsettled forever.
- `test/review-rounds.test.ts:384-415` (`"a level L seat that cannot run, with no fallback, is an outage that stops the other seat"`) spawns ~14 short/fast fake CLI processes through `run()` (including Call 3's immediately crashing `codex`) and timed out at 300 s twice consecutively on PR #1536.
- `test/review-fakes.ts:521-540` unsets `FAKE_HANG` and `FAKE_HANG_CODEX` in `setup()`, but omits `FAKE_HANG_CLAUDE`.

Implementation notes:

- Refactor `run()` in `packages/cli/src/review.ts:2209-2308` to use `Bun.spawn` / `spawnPiped` (the primitive `remoteGit` already uses, whose `exited` promise settles even when the child exits before `spawn()` returns; do not keep `node:child_process.spawn` with earlier listener registration, because `close` can already fire inside `spawn()` itself on macOS/Bun). Preserve stdout/stderr bounded tails, line-reader early termination (`"end"`), `SIGTERM` + `ABORT_GRACE_MS` `SIGKILL` cancellation, and process-group cleanup.
- Inspect the two-FIFO rendezvous (`sol-ready` / `sol-ready.waiting`) in `test/review-rounds.test.ts:384-415` and `test/review-fakes.ts:180-191, 258-273` to ensure teardown cannot block if either fake exits unexpectedly, and unset `FAKE_HANG_CLAUDE` in `test/review-fakes.ts:521-540`.
- Reproduce under CPU-constrained / delayed execution (for example single-core pinning or an injected delay before listener attachment) and verify both the outage exit-3 + Sol-reaped assertion and the missing-marker exit-1 case pass reliably.

## Closes

- [#1538](https://github.com/kixel-ai/quest/issues/1538)
