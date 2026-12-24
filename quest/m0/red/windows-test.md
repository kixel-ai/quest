# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest-land
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `gate holds a command on CPU pressure only until it is quick, logging its lane and waits against the existing host metrics schema`
- `runaway OOM, SIGKILL, and expired runs record capped memory while revoking light status and keeping CPU`
- `the flush Quest starts in the background is the scheduler`
- `windows-test`

Failed scheduled runs:

- [Windows run 51578273229 attempt 1](https://github.com/kixel-ai/quest/actions/runs/51578273229) at `bed87104d1a0c4c7dc268ad7109b638ab581ab37`: [windows (x64) / windows](https://github.com/kixel-ai/quest/actions/runs/51578273229/job/159413801666), [windows (arm64) / windows](https://github.com/kixel-ai/quest/actions/runs/51578273229/job/159413801701)
