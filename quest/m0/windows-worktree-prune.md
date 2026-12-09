# [S] Make worktree pruning work on native Windows

## Goal

Let `Worktrees.prune` (`packages/cli/src/worktree.ts`) tell which processes use a checkout on native Windows, so idle released checkouts are pruned there and the four `test/worktree.test.ts` "pruning" tests pass natively.

Non-goals: skipping the pruning tests on `win32` or loosening their assertions.

## Plan

`processDirectories()` returns `undefined` on `win32`, so `prune()` keeps every candidate (the tests expect removals but get `[]`) and `external()` throws `cannot tell which processes use a checkout on win32` under `--all`. Found running `just test` on native Windows for [kixel-ai/quest#1665](https://github.com/kixel-ai/quest/pull/1665).

- Implement `processDirectories()` for `win32` (each process's current directory, such as via the Restart Manager API or a native helper), or, if no reliable source exists, choose the supported path at setup: make `prune` refuse on `win32` with a clear error and have the tests assert that refusal there.
- Verification: `bun test test/worktree.test.ts -t pruning` and `just test` pass on native Windows.

## Hosts

- windows - the failure only reproduces on `win32`
