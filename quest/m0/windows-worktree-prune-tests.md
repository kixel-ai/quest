# [S] Fix the worktree pruning tests on Windows

## Goal

`bun test test/worktree.test.ts -t pruning` passes natively on Windows, with every assertion still running on Linux and macOS.

Non-goals: changing which checkouts pruning removes on Linux or macOS.

## Plan

Found by [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690), whose `just test` on a Windows host failed these four `pruning` cases on code it does not touch: "removes checkouts released an hour ago before creating ...", "prunes on creation only when free space could not admit the reserve otherwise", "keeps pruning when a released checkout's directory was deleted by hand", and "removes other tools' finished worktrees only with --all".

`processDirectories()` in `packages/cli/src/worktree.ts` reads `/proc` on Linux and `lsof` on macOS and returns `undefined` elsewhere, so on Windows `prune()` removes nothing and `prune({ repository })` throws `cannot tell which processes use a checkout on win32`.

- Verification: the four cases on native Windows, plus `just check` and `just test` on Linux.

## Hosts

- windows - reproduce and verify natively

## Waiting

- Maintainer: Windows cannot tell which processes work in a checkout, so `quest` never auto-prunes there and four `pruning` tests in `test/worktree.test.ts` fail. Should Windows learn to prune, or should the tests stop expecting it?
  - Test the Windows behavior as it is (Recommended) - run the four cases where the host can tell, and assert on Windows that pruning keeps every checkout and `--all` refuses; small, and no new production path
  - Detect in-use checkouts on Windows - Windows hosts reclaim idle checkouts too, at the cost of a new native process-directory probe to build and trust

## Related

- [Run the own-queue tests on Windows](/quest/m1/windows-own-queue-tests.md) - the same native Windows test gap in another suite
