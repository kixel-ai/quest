# [S] Make the release-gating suite windows-test pass on main

## Goal

The release-gating `quest.toml` test `windows-test` passes again in `main`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest-land
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

Failing units and tests:

- `merge --land of what only a person may land > a claim that only deletes its quest waits for a pick, even with more files than GitHubs compare lists`
- `windows-test`

Failed scheduled runs:

- [Windows run 52745749743 attempt 1](https://github.com/kixel-ai/quest/actions/runs/52745749743) at `7d4d40fe11fcbddcb63a22fccc17afe1eac7520f`: [windows (x64) / windows](https://github.com/kixel-ai/quest/actions/runs/52745749743/job/163250216284)
