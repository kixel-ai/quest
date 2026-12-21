---
description: Use when the user asks to finish up or wind down a /quest-run without starting new quests or issue triage. Not for starting or continuing quest work.
skills: run
---

Wind down this session's `/quest-run` without asking: start no quests or issue triage and stop no running agents. `/quest-run` applies except here:

- **Start nothing new**: dispatch no `/quest-start`, new issue triage, or new issue writers, and take over no stale claims. Dispatch `/quest-iterate`/`/quest-review` only for an agent's active PR or an active merge pick.
- **Keep agents running**: resume any stopped early or hitting transient errors; handle reports per `/quest-run`.
- **Merge**: under `/quest-run`'s write-access gate, evaluate ready PRs (auto-merge or pick prompt) and run `/quest-merge` on picks; ask pending questions while agents run. Under `/quest-afk`, follow `/quest-afk`'s decision and merge rules. Once agents finish, wait on this session's queued active merge picks via `quest wait --land <pr...>` and handle any `landing-stopped` handbacks per Merge picks.
- **Done** when no agent runs, no active merge pick remains queued, and every other open PR is settled, skipped, handed back, or waiting. Sweep remaining worktrees/merged branches per Coordination; end with its summary plus landed/remaining picks and PRs needing work.
