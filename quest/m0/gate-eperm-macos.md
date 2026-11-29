# [S] The gate's process-group tests pass on macOS in the full suite

## Goal

On macOS, `test/gate.test.ts`'s process-group cases pass in every full `just test` run.
Today one or two fail intermittently with `kill()` `EPERM` and pass when the file runs alone; at least six agents hit it during the 2026-11-29 `/quest-run`, on this repository's macOS hosts.
The fix is at the root cause, in the gate or the test, never a retry or a looser assertion.
Non-goal: the Linux cgroup paths, which [#1024](https://github.com/kixel-ai/quest/pull/1024) fixed.

## Plan

- Reproduce under full-suite load first (the suite runs files in parallel since `bun test` replaced vitest).
- Hypothesis to check: Darwin's `kill(-pgid, sig)` returns `EPERM`, where Linux succeeds, when every member of the group is a zombie or the group has already been reaped, so a signal sent as a group's last member exits races into `EPERM`. The calls are `process.kill(-child.pid!, name)` in `src/cli/gate.ts` and the test's `group` helper in `test/gate.test.ts`. If so, the gate treats that `EPERM` on its own spawned group as already gone, like `ESRCH`, and the test asserts the same.
- Name the culprit under `## Caused by` only if a diff confirms one.

## Hosts

- macos - the failure is Darwin's `kill()` behavior and does not reproduce on Linux
