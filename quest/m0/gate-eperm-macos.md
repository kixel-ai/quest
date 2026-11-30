# [S] The gate's process-group tests pass on macOS in the full suite

## Goal

On macOS, `test/gate.test.ts`'s process-group cases pass in every full `just test` run.
Today one or two fail intermittently with `kill()` `EPERM` and pass when the file runs alone; at least six agents hit it during the 2026-11-29 `/quest-run`, on this repository's macOS hosts.
The fix is at the root cause, in the gate or the test, never a retry or a looser assertion.
Non-goal: the Linux cgroup paths, which [#1024](https://github.com/kixel-ai/quest/pull/1024) fixed.

## Plan

- Reproduce under full-suite load first (the suite runs files in parallel since `bun test` replaced vitest).
- Then find which signal call throws, and whether its target group still has live members when it does. The gate already treats Darwin's `EPERM` for a group of only zombies as gone (`packages/cli/src/gate.ts`, beside `process.kill(-child.pid!, name)`), so the remaining throw is likely elsewhere, such as the test's `group`, `just`, or `gate` helpers in `test/gate.test.ts`. Those must deliver a signal to a live process, so swallowing `EPERM` there would hide a failed delivery; fix why the target is gone or foreign at that moment instead.
- Name the culprit under `## Caused by` only if a diff confirms one.

## Hosts

- macos - the failure is Darwin's `kill()` behavior and does not reproduce on Linux
