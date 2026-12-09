# [S] Fix the worktree pruning tests on Windows

## Goal

`bun test test/worktree.test.ts -t pruning` passes natively on Windows, with every assertion still running on Linux and macOS.

Non-goals: changing which checkouts pruning removes on Linux or macOS.

## Plan

Found by [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690), whose `just test` on a Windows host failed these four `pruning` cases on code it does not touch: "removes checkouts released an hour ago before creating ...", "prunes on creation only when free space could not admit the reserve otherwise", "keeps pruning when a released checkout's directory was deleted by hand", and "removes other tools' finished worktrees only with --all".

`processDirectories()` in `packages/cli/src/worktree.ts` reads `/proc` on Linux and `lsof` on macOS and returns `undefined` elsewhere, so on Windows `prune()` removes nothing and `prune({ repository })` throws `cannot tell which processes use a checkout on win32`.

- Decided 2026-12-08 (maintainer, /quest-run): ✅ test the Windows behavior as it is (rejected: a native process-directory probe so Windows prunes too). Run the four cases where the host can tell which processes use a checkout, and assert on Windows that pruning keeps every checkout and that `--all` refuses. No new production path.
- Verification: the four cases on native Windows, plus `just check` and `just test` on Linux.

## Hosts

- windows - reproduce and verify natively

## Closes

- [#1699](https://github.com/kixel-ai/quest/issues/1699)

## Related

- [Run the own-queue tests on Windows](/quest/m1/windows-own-queue-tests.md) - the same native Windows test gap in another suite
