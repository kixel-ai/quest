---
description: Use to run /quest-run across this machine and linked remote environments, packing ready quests and PR work onto hosts in placement order (add afk for unattended decisions). Not for a single quest, PR, or local-only run.
skills: run
---

Run `/quest-run` across this machine and linked hosts (`t3_environment_links`; ask before local-only if links are off). Keep questions and `/quest-merge` local. Link-label args limit the remotes; skip those without this repository.

- **Schedule**: give every `quest next` `--hosts <host,...>`, only hosts the placement rules allow, in their order (`local` first by default). Keep a PR with unpushed local work local.
- **Other dispatches**: run `quest admit --try` down `fleet.ranked`, or for ad-hoc work down `--hosts` from the top. Dispatch on exit 0, else try the next (3 busy, 1 or 255 failed). Only when no healthy host remains, give a failed or SSH-less host 1 active task.
- **Dispatch** remotes with `delegate_task` (`target.environmentId`, no `isolation`). Brief clean linked worktrees (PRs under `.worktrees/`) and cleanup per Coordination. Fail over only with no unpushed work.

`"status"` names hosts. `/quest-finish`, `/quest-afk`, and `/quest-back` span all of them.
