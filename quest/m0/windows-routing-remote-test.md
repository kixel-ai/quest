# [XS] Fix the remote routing test on Windows

## Goal

`bun test test/routing-remote.test.ts` passes natively on Windows without skipping its assertions.

## Plan

Found by [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690), whose `just test` on a Windows host failed "a remote host's unparseable routing is skipped, not fatal to the report" on code it does not touch.

The test puts a `#!/bin/sh` script named `ssh` first on `PATH`. Windows does not run it, so `readRemoteState` reaches the real `ssh`, which fails with `Could not resolve hostname box`.

- Give the test an `ssh` stand-in Windows can execute, as `fake()` in `test/agent.test.ts` does with `.cmd` shims, keeping the same assertions on every OS.
- Verification: the test on native Windows, plus `just check` and `just test` on Linux.

## Hosts

- windows - reproduce and verify natively
