# [S] Bound reviewer status probes and process-group teardown in review.ts

## Goal

Bound reviewer login status checks (`loggedIn` in `packages/cli/src/review.ts`) with a timeout that reports `unavailable` naming the command and timeout so `quest review` and `quest advise` advance to the next seat instead of stalling, and enforce process-group teardown with bounded pipe teardown in `run()` for both timed-out status probes and cancelled reviewer turns.

Non-goals: changing the reviewer turn budget, weakening confinement in [kixel-ai/quest#1594](https://github.com/kixel-ai/quest/pull/1594), or treating caller cancellation or genuine login rejection as a probe timeout.

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ use process-group teardown with bounded pipe teardown in `run()` for both timed-out status probes and cancelled reviewer turns, reusing `remoteGit()`'s process-group pattern (`packages/cli/src/review.ts:3153-3198`) and the Windows tree kill in `signalProcess()` (`packages/cli/src/program.ts:333-346`) (rejected: bounding status probes only).

Implementation design (`packages/cli/src/review.ts`, `test/review.test.ts`, `test/advise.test.ts`):

1. **Coordinate with `run()` signature changes in [kixel-ai/quest#1594](https://github.com/kixel-ai/quest/pull/1594):**
   - `run()` currently sits at `packages/cli/src/review.ts:2237-2322` with positional trailing arguments `(reader?, signal?)`, and open PR [kixel-ai/quest#1594](https://github.com/kixel-ai/quest/pull/1594) refactors them to an options object `{ reader, signal, sandbox }`. Check `#1594`'s state when starting and use an options-object shape compatible with `sandbox` so both changes compose cleanly.
2. **Process-group and bounded pipe teardown in `run()` (`packages/cli/src/review.ts:2237-2322`):**
   - Today `run()` spawns with `detached: false`, signals only the direct child (`child.kill(name)`) on Unix, and unconditionally awaits `Promise.all([child.exited, decode(child.stdout), decode(child.stderr)])`. A descendant (such as `agy`'s language server) that outlives the direct child or keeps a pipe descriptor open can strand teardown indefinitely.
   - On Unix (`process.platform !== "win32"`), spawn the CLI in its own process group (`detached: true`) and signal `-child.pid` (`SIGTERM`, then `SIGKILL` after `ABORT_GRACE_MS` at `packages/cli/src/review.ts:2332`, plus forwarding `SIGINT`/`SIGTERM`/`SIGHUP`), reusing `remoteGit()`'s pattern (`packages/cli/src/review.ts:3153-3198`, with the same accepted trade-off that a hard `SIGKILL` on `quest` itself relies on outer process/cgroup supervision rather than the parent process group). On Windows, continue using `signalProcess(child.pid, name, env)` (`taskkill.exe /pid <pid> /t /f` at `packages/cli/src/program.ts:333-346`).
   - Bound pipe teardown on stop/timeout/cancellation: once teardown finishes (after `child.exited` or post-`SIGKILL` grace), cancel/abort any still-open stdout/stderr `ReadableStream` readers so a surviving descendant holding an inherited pipe cannot block `run()` forever.
3. **Timeout for reviewer login status checks (`loggedIn` at `packages/cli/src/review.ts:2409-2437`):**
   - Bound `loggedIn`'s call to `run(reviewer.status, ...)` with a status-probe timeout (matching `agyVersion`'s bounded-probe precedent at `packages/cli/src/review.ts:1792-1811`, without altering reviewer turn timeouts).
   - Distinguish probe timeout from caller `signal` cancellation and genuine login failure:
     - Caller `signal` abort still aborts the review/advise call rather than falling through to another seat.
     - Ordinary non-zero login rejection keeps its existing logged-out / `remoteStatus` handling.
     - Probe timeout triggers process-group + bounded pipe teardown, runs `finally` cleanup for isolated workspaces (`packages/cli/src/review.ts:2434-2436`), and throws `ReviewerUnavailableError(harness, "unavailable", ...)` naming the status command and timeout (without dumping credentials or raw output) so `quest review` and `quest advise` move on to the next seat; preserve that sanitized command and timeout diagnostic in skip/fallback output when another seat succeeds.
4. **Verification:**
   - Add deterministic unit tests (synchronizing on child readiness via stdout/sentinel file rather than host-clock sleeps) using a stub CLI that spawns a descendant holding stdout/stderr open:
     - timed-out `loggedIn` tears down the whole process group within bounded time, leaves no orphaned descendant, removes its temporary workspace, reports `unavailable` with the command and timeout, and falls back to the next seat;
     - a cancelled reviewer turn tears down its process group and returns promptly even when a descendant held a pipe open;
     - caller cancellation during `loggedIn` aborts instead of reporting `unavailable`;
     - normal login rejection still reports logged-out.

## Closes

- [#1816](https://github.com/kixel-ai/quest/issues/1816)

## Related

- [Confine read-only agy on macOS with a native Seatbelt profile](/quest/m1/agy-macos-seatbelt.md) - [kixel-ai/quest#1594](https://github.com/kixel-ai/quest/pull/1594) also updates `run()`'s signature and hit hung confined `agy models` probes
