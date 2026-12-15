# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest land watch
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `start on GitHub > retries recursive submodule initialization before attaching the claim branch`
- `windows-test`

Failed scheduled runs:

- [Windows run 49470574182 attempt 1](https://github.com/kixel-ai/quest/actions/runs/49470574182) at `d8fcc56a61b8ce5f607bfb909918e9b8b01969d1`: [x64 / windows](https://github.com/kixel-ai/quest/actions/runs/49470574182/job/152289584623), [arm64 / windows](https://github.com/kixel-ai/quest/actions/runs/49470574182/job/152289585210)
