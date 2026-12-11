# [XS] Stop suggesting prune --all where it cannot run

## Goal

When `quest worktree create` refuses for lack of free space on a host that cannot tell which processes use a checkout (Windows), its message suggests only remedies that work there, such as `quest worktree remove`, not `quest worktree prune --all`, which always refuses on that host.

## Plan

Found by [kixel-ai/quest#1778](https://github.com/kixel-ai/quest/pull/1778)'s review: `Worktrees.admit` in `packages/cli/src/worktree.ts` always names `quest worktree prune --all`, while `external()` throws `cannot tell which processes use a checkout on win32` there. Choose the hint from whether `processDirectories()` can probe, and extend the Windows `pruning` case in `test/worktree.test.ts` to assert the hint.

## Hosts

- windows - verify the hint natively
