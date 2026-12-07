---
description: Use to run /quest-run across this machine and linked remote environments, spreading ready quests and PR work across all available compute. Not for a single quest, PR, or local-only run.
skills: run
---

Run `/quest-run` with `/quest-start`, `/quest-iterate`, and `/quest-review` across local and reachable linked environments; `/quest-run` applies except here. Keep reads, triage, picks, questions, and `/quest-merge` local.

- **Pool**: call `t3_environment_links` (if absent, report Linked environments off and ask before running locally). Matching labels limit remote hosts while keeping local (drop local only if asked); report unknown/unreachable ones once; other args filter quests. Read each host's OS (`t3_environment_read`: `darwin`->`macos`, `win32`->`windows`) and `orchestrator_capabilities`; skip remotes missing this repo unless asked to clone.
- **Schedule**: place `## Hosts`-constrained quests first, matching OS and `models`; spread across least-busy hosts (keep PRs with local uncommitted work local). Local uses `quest agent admit`; remotes pace across idle hosts via `t3_thread_list`.
- **Dispatch**: remote workers use async `delegate_task` with `target.environmentId` and no `isolation` (remotes reject `"worktree"`, starting in root). Brief remotes to keep root clean on the default branch: `/quest-start` uses `quest start`'s worktree; `/quest-iterate`/`/quest-review` use a `.worktrees/` worktree. Fail over on outage/limit (release empty claims). `"status"` names hosts; `/quest-finish`/`/quest-afk` span all hosts.
