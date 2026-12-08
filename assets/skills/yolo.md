---
description: Use to run /quest-run across this machine and linked remote environments, spreading ready quests and PR work across all available compute. Not for a single quest, PR, or local-only run.
skills: run
---

Run `/quest-run` with start/iterate/review workers across local and reachable linked environments; `/quest-run` applies except here. Keep reads, triage, picks, questions, and `/quest-merge` local.

- **Pool**: call `t3_environment_links` (if off, say so and ask before running locally). Args matching link labels limit remotes while keeping local (drop local only if asked); report unknown/unreachable labels once; rest filter quests. Read OS (`t3_environment_read`: `darwin`->`macos`, `win32`->`windows`) and `orchestrator_capabilities`; skip remotes lacking this repo unless asked to clone.
- **Schedule**: match `## Hosts` (read base quest for PRs too) to OS and `models`, constrained quests first; keep dirty local PRs local. Admit locally with `quest agent admit`; on remotes, admit there or cap at 1 active `t3_thread_list` task per host, picking least-busy hosts.
- **Dispatch**: remotes use async `delegate_task` (`target.environmentId`, no `isolation`). Brief remotes to check root is clean on default branch before `quest start` (else `.worktrees/` or stop), enter `.worktrees/` first for iterate/review, and remove finished worktrees (prune remaining merged/closed ones at Done). Release claims on failover only with no unpushed work on that host. `"status"` names hosts; `/quest-finish`/`/quest-afk` span all hosts.
