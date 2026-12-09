# [XS] Make test/routing-remote.test.ts's fake ssh run on native Windows

## Goal

Make "a remote host's unparseable routing is skipped, not fatal to the report" in `test/routing-remote.test.ts` pass on native Windows.

Non-goals: changing `readRemoteState`'s real SSH invocation.

## Plan

The test writes an extensionless `#!/bin/sh` `ssh` stub into a temp `PATH` directory; on `win32`, `spawnSync("ssh")` in `packages/cli/src/routing.ts` resolves the system OpenSSH instead, which fails with `Could not resolve hostname box`. Found running `just test` on native Windows for [kixel-ai/quest#1665](https://github.com/kixel-ai/quest/pull/1665).

- Give the stub a form Windows resolves (such as an `ssh.cmd` wrapper invoking `sh`, as other Windows test stubs in `test/` do) or inject the ssh command into `readRemoteState`.
- Verification: `bun test test/routing-remote.test.ts` and `just test` pass on native Windows.

## Hosts

- windows - the failure only reproduces on `win32`
