# [S] Handle inaccessible macOS process directories during worktree pruning

## Goal

Worktree pruning on macOS handles an unrelated process whose current directory is inaccessible. It preserves checkouts whose use cannot be ruled out and doesn't fail reserve checks on unrelated paths.

## Plan

`lsof` can list a process's current directory even when macOS denies `realpath` on it. Reproduced on `origin/main` in six worktree tests while validating [the writer query fallback](https://github.com/kixel-ai/quest/pull/1761).

Exercise the inaccessible-directory case with a fixture so the pruning tests don't depend on other processes on the host.
