# [S] Fix macOS TrackedScopes drain hang on mid-exec descendants

## Goal

Fix `TrackedScopes.vacated()` in `packages/cli/src/tracked.ts` so descendants adopted after the initial `SIGSTOP`/`SIGKILL` pass (such as a background child that was mid-`execve` between sequential `/bin/ps` calls) are signalled and terminated rather than waited on forever, and register an `onTestEnd` child-cleanup closer in `test/worktree.run.test.ts`.

Non-goals: loosening the exit-7 or detached-child assertions in `test/worktree.run.test.ts` or weakening orphan-cleanup guarantees.

## Plan

Verified on `main` (untouched by PR #1544 and distinct from `#1527`):

- In `test/worktree.run.test.ts:89`, `/bin/sh` forks `sleep 1000 &` and exits immediately with status 7.
- `TrackedScopes.run`'s exit handler (`packages/cli/src/tracked.ts:381-389`) calls `tree.kill()` (`tracked.ts:222-232`) -> `signal("SIGSTOP", ...)` -> `snapshot(true)` (`tracked.ts:106-107`), which runs two separate sequential `/bin/ps` calls (`ARGS`, then `ENVIRONMENTS`).
- When the background child is mid-`execve` from `/bin/sh` to `sleep 1000` between those two `ps` calls, `environment(words, args)` (`tracked.ts:88-91`) sees mismatched commands and returns `[]`. Because `/bin/sh` already exited (`ppid = 1`), `adopt()` (`tracked.ts:135`) skips it and `SIGKILL` is sent to nothing.
- Immediately after, `tree.kill()` calls `await this.vacated(DRAIN_MS)` (`tracked.ts:231, 209-215`). Once `sleep 1000` finishes `execve`, `adopt()` adds it to `held.processes`, and `vacated()` loops `this.update(await snapshot(true)); await sleep(25)` without ever signalling newly adopted processes, hanging for 1,000 s until Bun's 300 s suite timeout fires.
- On timeout, `test/fixture.ts:65-68` `afterEach` deletes the temp dir while `run.child` is still alive (`supervise()` at `test/worktree.run.test.ts:34-67` registers no `onTestEnd` closer), causing the downstream `ENOENT` on `state/lock.<uuid>`.

Implementation notes:

- In `packages/cli/src/tracked.ts`, ensure `kill()` / `vacated()` re-runs `SIGSTOP`/`SIGKILL` whenever `update()` adopts new processes during the drain loop (until a clean snapshot shows zero held processes and no new adoptions), and check whether Linux's `supervise.ts:172-204` (`vacated(group)` waiting solely on `fs.watch(cgroup.events)`) needs a bounded fallback poll to prevent the analogous watcher-startup miss.
- In `test/worktree.run.test.ts` (`supervise()`), register an `onTestEnd` closer that kills and awaits `run.child` before `afterEach` removes the fixture directory so a test abort never leaves a live supervisor racing against temp-dir deletion.
- Add a deterministic unit test reproducing a descendant that becomes visible only on a subsequent snapshot during `kill()`/`vacated()` and verify it is killed promptly instead of hanging.

## Closes

- [#1547](https://github.com/kixel-ai/quest/issues/1547)
