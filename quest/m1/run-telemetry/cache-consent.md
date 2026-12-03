# [S] Honor host metrics consent at task cache publication

## Goal

Withdrawing host metrics consent before task cache publication omits that run’s resource measurements while retaining its cacheable result.

## Plan

The local pass currently includes `resources` based on the initial `capture` flag. Check that the original consent generation still governs resource measurements when writing the pass. Cover withdrawal followed by re-enabling during the same run, and verify a later hit can still reuse the result.

Coordinate with the [remote-cache PR](https://github.com/kixel-ai/quest/pull/1092). It currently checks whether metrics are enabled at upload, which still permits a disable and re-enable during the producing run. Apply the same consent rule at publication if the remote path lands.
