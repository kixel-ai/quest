# [M] Stop the gate tests that flake in the merge queue

## Goal

`test/gate.test.ts` passes on every merge-queue run whose tree didn't break the gate, so no unrelated PR leaves the queue for another round.
Two of its tests failed back to back on the queue's self-hosted runner while [kixel-ai/quest#1013](https://github.com/kixel-ai/quest/pull/1013), which touches no gate code, was landing. Both then passed 5 of 5 and 6 of 6 times in the land fixer's checkout:

- "concurrent gates leave only whole lines" ([run](https://github.com/kixel-ai/quest/actions/runs/46211423681)): one of eight concurrent gates exited 1 with `cannot confirm that quest-gate-….scope stopped: ENODEV: no such device, write`, from `src/cli/supervise.ts`. A real `quest gate` run can fail the same way.
- "an owner using a process group > killing stops a command that ignores the request" ([run](https://github.com/kixel-ai/quest/actions/runs/46212274238)): the killed command exited 0 (`test/gate.test.ts:1276`).

Non-goals: retries, sleeps, longer timeouts, looser assertions, or listing either test as known-flaky.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` closing the `/quest-run` on the model ladders): ✅ fix both at the root (rejected: dropping it and requeueing on each flake).

Reproduce each first, such as under CPU contention with `quest gate`, then fix the cause. Leads, unconfirmed:

- ENODEV: `kill()` already ignores `ENOENT` and `ENODEV` once the cgroup's directory is gone, but rethrows them while it still exists (`src/cli/supervise.ts`), and the gate wraps that as `Retained`. The gate releases the cgroup's holder (`hold?.destroy()`) before `kill(group)`, so systemd may be removing the emptied scope while the gate writes: the write fails before the directory disappears. A cgroup mid-removal holds no process, so that case is a stop, not a failure. Reproduce it before relying on this; another step in that `try`, such as `vacated()` or `emptied()`, may be what threw.
- Exit 0: `descendant()` spawns `sleep` before the test's `trap '' TERM`, so the SIGTERM kills `sleep`. A bare `wait` then returns 0, and the shell can exit 0 by itself before the SIGKILL lands. If so, the command doesn't ignore the request as the test means it to; the test is wrong, not the gate.

Name the PR that introduced each cause under `## Caused by` once blame confirms it. The tests date from [#261](https://github.com/kixel-ai/quest/pull/261) and [#685](https://github.com/kixel-ai/quest/pull/685), and the stop path last changed in [#830](https://github.com/kixel-ai/quest/pull/830).
