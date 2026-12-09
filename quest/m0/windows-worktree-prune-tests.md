# [S] Make worktree pruning tests pass on native Windows

## Goal

The four `pruning` tests in `test/worktree.test.ts` ("removes checkouts released an hour ago…", "prunes on creation only when free space…", "keeps pruning when a released checkout's directory was deleted by hand", "removes other tools' finished worktrees only with --all") fail on native Windows (found in [#1696](https://github.com/kixel-ai/quest/pull/1696)): `processDirectories` in `packages/cli/src/worktree.ts` reads process working directories only on Linux and macOS, so pruning keeps every checkout and `prune --all` throws `cannot tell which processes use a checkout on win32`.

## Hosts

- windows - reproduce and verify on native Windows

## Waiting

- Maintainer: should worktree pruning support Windows, or should its tests be scoped to Linux and macOS?
  - Support Windows (Recommended) - read each process's working directory so pruning reclaims checkouts on Windows agent hosts too
  - Scope the tests to Linux and macOS - keeps Windows pruning a documented no-op and the native suite green without new platform code
