---
description: Use when the user asks to finish up or wind down a /quest-run, letting running agents finish without starting new quests, then planning follow-ups. Not for starting or continuing quest work.
skills: run
---

Wind down this session's `/quest-run` without asking how: start no quests and stop no running agents. `/quest-run`'s rules below apply except where this overrides them.

- **Start nothing new**: dispatch no `/quest-start` and take over no stale claims. Dispatch `/quest-iterate` or `/quest-review` only to carry a PR an agent already works on to its handoff, or an active merge pick (standing or the user's) to landing, such as recording its pick round's answers or getting past a landing stop.
- **Keep agents running**: resume any that stop early or hit transient errors, and handle each report as `/quest-run` does.
- **Merge**: still evaluate every open ready PR for a standing pick or the pick prompt, and run `/quest-merge` on picks; ask pending questions while agents run. Under `/quest-afk`, follow its merge rules instead. Wait on running agents only, never on the merge queue.
- **Done** when no agent is running and every open PR is settled, skipped, handed back, queued, or waiting on the user or externally. Clean up worktrees as Coordination says, then `/quest-plan` unowned follow-ups as `/quest-run`'s Loop does (afk: list them unplanned instead). End with its final summary, also listing picks still in the queue and PRs left needing work.
