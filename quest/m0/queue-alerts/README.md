# Reduce spurious merge-queue alerts

## Goal

Eliminate spurious and redundant merge-queue `[alert]` spam emitted by `quest-land` by guarding queue alert sends and retries with a grace window and live PR state checks, mechanically resolving link-only delete/modify `quest/` conflicts in `MergeWorktree`, and retrying mid-build runner shutdowns once instead of handing the PR back.

Non-goals: modifying private host or alert-receiver code outside `kixel-ai/quest` (such as `t3-alerts` coalescing or macOS `launchd-alerts`), changing CI or `red_suite` alerts, or duplicating `/quest/m0/pr-flow/`.
