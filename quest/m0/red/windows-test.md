# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest land watch
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `a remote hosts unparseable routing is skipped, not fatal to the report`
- `the profile quotes paths as SBPL strings and refuses a control character`
- `windows-test`

Failed scheduled runs:

- [Windows run 49044900760 attempt 1](https://github.com/kixel-ai/quest/actions/runs/49044900760) at `ddcf38a8353252d4a5964534d878ba83e4b784e3`: [x64 / windows](https://github.com/kixel-ai/quest/actions/runs/49044900760/job/150859792895), [arm64 / windows](https://github.com/kixel-ai/quest/actions/runs/49044900760/job/150859793184)
