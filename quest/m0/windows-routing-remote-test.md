# [XS] Fix the remote routing test on Windows

## Goal

`bun test test/routing-remote.test.ts` passes natively on Windows without skipping its assertions.

## Plan

Found by [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690), whose `just test` on a Windows host failed "a remote host's unparseable routing is skipped, not fatal to the report" on code it does not touch.

The test puts a `#!/bin/sh` script named `ssh` first on `PATH`. Windows does not run it, so `readRemoteState` reaches the real `ssh`, which fails with `Could not resolve hostname box`.

- `readRemoteState` in `packages/cli/src/routing.ts` runs `spawnSync("ssh", ...)` without a shell, so a `.cmd` shim on `PATH` is not found either. Give the test a stand-in that call resolves on Windows, or pass the test its own process call, keeping the same assertions on every OS.
- Verification: the test on native Windows, plus `just check` and `just test` on Linux.

## Hosts

- windows - reproduce and verify natively

## Closes

- [#1700](https://github.com/kixel-ai/quest/issues/1700)
