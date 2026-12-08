---
description: Use when the user asks to finish up or wind down a /quest-run without starting new quests. Not for starting or continuing quest work.
skills: run
---

Wind down this session's `/quest-run` without asking: start no quests and stop no running agents. `/quest-run` applies except here:

- **Start nothing new**: dispatch no `/quest-start`, take over no stale claims, and start no new issue triage or `/quest-import` (exempting in-flight triage reports and `quest-import/*` PRs for confirmed keepers; list other untagged issues by link). Dispatch `/quest-iterate`/`/quest-review` only for an agent's active PR or an active merge pick.
- **Keep agents running**: resume any stopped early or hitting transient errors; handle reports per `/quest-run`.
- **Merge**: under `/quest-run`'s write-access gate, evaluate ready PRs (auto-merge or pick prompt) and run `/quest-merge` on picks; ask pending questions while agents run. Under `/quest-afk`, queue prompts per its rules. Wait only on running agents, never the merge queue.
- **Done** when no agent runs and every open PR is settled, skipped, handed back, queued, or waiting. Sweep remaining worktrees/merged branches per Coordination; end with its summary plus queued picks and PRs needing work.
