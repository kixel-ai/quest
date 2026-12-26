---
description: Use when the user asks to finish up or wind down a /quest-run without starting new quests. Not for starting or continuing quest work.
skills: run
---

Wind down `/quest-run` without asking: start no new quests, take over no stale claims, and stop no running agents.

- Keep running agents alive (resume transient failures); dispatch `/quest-iterate`/`/quest-review` only for active PRs or active merge picks.
- Evaluate ready PRs per `/quest-run` (or `/quest-afk`), wait on queued picks with `quest wait --land <pr...>` (handling `landing-stopped` per Merge picks), sweep created worktrees/branches, and summarize landed/remaining PRs.
