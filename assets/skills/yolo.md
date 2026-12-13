---
description: Use to run /quest-run across this machine and linked remote environments, spreading ready quests and PR work across all available compute. Not for a single quest, PR, or local-only run.
skills: run
---

Run `/quest-run` with start/iterate/review workers across local and reachable linked hosts; `/quest-run` applies except here. Keep reads, picks, questions, and `/quest-merge` local. Count `landing-stopped` rounds centrally so switching workers never resets a pick's limit.

- **Pool**: call `t3_environment_links` (if off, ask before running locally). Args matching link labels limit remotes (keep local unless asked to drop); report unknown/unreachable labels once; rest filter quests. Read OS (`t3_environment_read`: `darwin`->`macos`, `win32`/`windows`->`windows`), repos (`t3_project_list`), and `orchestrator_capabilities`; skip remotes without this repo unless asked to clone.
- **Schedule**: match `## Hosts` (base quest for PRs too) to OS and `models`, constrained first; keep dirty local PRs local. Admit locally via `quest agent admit`; on remotes, admit there or cap at 1 active `t3_thread_list` (`allProjects: true`, active `statuses`, paging `nextCursor`) task/host, least-busy first.
- **Dispatch**: remotes use async `delegate_task` (`target.environmentId`, no `isolation`). Brief remotes: if already in a clean linked worktree (e.g. T3 `worktree` mode), run `quest start` there and work in the path it prints (or confirm the current checkout is on the claimed branch), and follow iterate/review there (including Contributors before any checkout); in the main checkout, verify clean default branch before `quest start` (else `.worktrees/` or stop), use `.worktrees/` for any checkout iterate/review allows, and remove `.worktrees/` checkouts it creates (prune merged/closed at Done). Release claims on failover only without unpushed work there. `"status"` names hosts; `/quest-finish`/`/quest-afk` span all hosts.
