# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest-land
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `Git credential inspection leaves .git/config readable and catches URL userinfo and extraHeader`
- `mise reads no configuration of the hosts, in a main checkout or a linked worktree`
- `windows-test`
- `worktree root > takes the environment root before config.json`
- `worktree root > uses the default root and stable branch name`
- `worktree root > uses the environment root and namespaces each repository`

Failed scheduled runs:

- [Windows run 52100456267 attempt 1](https://github.com/kixel-ai/quest/actions/runs/52100456267) at `c347f3842783fd9fcee009e3bf0e214552ee8995`: [windows (x64) / windows](https://github.com/kixel-ai/quest/actions/runs/52100456267/job/161100074831)
