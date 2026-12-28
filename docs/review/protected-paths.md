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
`quest review accept --orchestrator` refuses their findings.

In an interactive `/quest-run` session (unless the base's `quest.toml` sets `[repo] auto_merge = false`), clean write-access and reviewed `security-pass exempt` bot PRs auto-merge without a pick unless they hit an `Ask first` gate (irreversible/high-blast-radius changes, dramatic changes in direction, or hard stops); `/quest-run` carries active picks and prompts only when maintainer attention is genuinely needed.
