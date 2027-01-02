---
description: Use when the user asks to plan a quest or scope unsettled work into quests. Not for implementing an existing quest.
guide: Model, Format, Creation, PR hygiene, Summaries
skills: grill
vision: true
---

1. **Search first**, everywhere Creation lists, by behavior, not keywords. Surface overlaps in round one.
2. **Interview** with grill. Confirm the Goal (outcome, why, non-goals) in round one only when scope is open or `[L]`+ (offering `"Drop"` and `"Yes, brainstorm first"` via `/quest-brainstorm`). Before locking an open approach, follow the vision and seek a 10x alternative: deleting a layer, sharing one core, or making the bug class unrepresentable. Settle empirical or UX forks with variants in a throwaway worktree.
3. **Write**: when standalone, make a settled single-issue `[XS]`/`[S]` fix inline, not a quest. Otherwise choose epics and milestones yourself, splitting `[L]`+ work into `[S]`/`[M]` quests unless a spike or dependency proves it atomic, preferring parallel quests and `## Related` over `## Required` or `## Waiting`, and drop work not ready to design. Recurring work states where the next run goes, what gates it, and when it ends. File cross-repository work as issues there, never as quests or PRs. Record decisions with reasons in the quest's Plan, or in PR `## Decisions` when they span or delete quests.
4. **Land**: commit on `quest-plan/<slug>` (an inline fix on a normal branch), open a draft PR, record the pick in `## Decisions` (`Maintainer:`, or `Orchestrator:` on `decisions = "orchestrator"` bases) naming each quest's path, and run `/quest-review`. With no open review decision, run `/quest-merge` unasked if `quest pr ready` did not land it.
