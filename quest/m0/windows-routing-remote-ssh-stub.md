# [XS] Fix the routing-remote test's ssh stub on native Windows

## Goal

`test/routing-remote.test.ts` ("a remote host's unparseable routing is skipped, not fatal to the report") passes on native Windows. Found in [#1696](https://github.com/kixel-ai/quest/pull/1696): the test puts a `#!/bin/sh` script named `ssh` on `PATH`, which Windows process creation never resolves, so the real OpenSSH runs and fails with `Could not resolve hostname box`.

## Hosts

- windows - reproduce and verify on native Windows
