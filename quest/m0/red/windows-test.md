# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest land watch
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `a tmpfs cap adds to the memory charge, and stays claimed until filled`
- `windows-test`

Failed scheduled runs:

- [Windows run 49181653647 attempt 1](https://github.com/kixel-ai/quest/actions/runs/49181653647) at `6c65697cd02d412b78183e693a758aa0ef825082`: [x64 / windows](https://github.com/kixel-ai/quest/actions/runs/49181653647/job/151295720382), [arm64 / windows](https://github.com/kixel-ai/quest/actions/runs/49181653647/job/151295720571)
