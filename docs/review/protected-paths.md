# Protected paths

Changes under `.github/workflows/` or `.github/actions/` are protected, including
either side of a rename, because workflows and actions can access repository
secrets. Landing also treats a diff of 300 or more files as protected because
GitHub's compare API may omit paths at that limit.

Every protected head needs a passing `quest review` covering its diff.
`quest pr land` refuses `--allow-unreviewed` on these heads. The queue and
recovery ignore `Maintainer decision: land unreviewed <sha>` for them, even
when the watcher regenerated the head from one that qualified for the override.

The PR's size determines its review level. Changes to workflows, actions, or
`CODEOWNERS` require [two reviewers](seats.md) at every size, and
`quest review accept --orchestrator` refuses their findings. They also land only
by a person's pick (`protected_path` in [File gates](../pull-requests/own.md#file-gates)). For which ready PRs
auto-merge without a pick, see [`quest next`](../pull-requests/next.md) and
[Land without a pick](../pull-requests/own.md#land-without-a-pick).
