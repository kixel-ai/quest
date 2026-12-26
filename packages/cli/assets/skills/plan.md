---
description: Use when the user asks to plan a quest or scope unsettled work into quests. Not for implementing an existing quest.
guide: Model, Format, Creation, Summaries
skills: grill
---

Plan at `medium` effort unless the user asks for a deep architecture spike.

1. **Search first**: the quest tree, git history, open PRs touching `quest/`, and related, upstream, and downstream repositories, by affected behavior rather than keywords. Surface overlaps in round one.
2. **Interview** with grill. Round one confirms only the one-sentence Goal (outcome, why, non-goals), offering `"Drop"` and `"Yes, brainstorm first"` (`/quest-brainstorm`; recommended for an open approach or `[L]`+, unless already brainstormed). Before locking an open approach, look for a 10x alternative: deleting a layer, sharing one core, or making the bug class unrepresentable. Settle an empirical or UX fork with throwaway variants in a throwaway worktree.
3. **Write**: when standalone, make a tiny settled fix inline instead of an `[XS]` quest. Otherwise choose splits, epics, and milestones yourself, splitting `[L]`+ work into independently landable `[S]` or `[M]` quests unless a spike or dependency proves it atomic, preferring parallel quests and `## Related` over `## Required` or `## Waiting`, and drop work not ready to design. Recurring work states where the next run goes, what gates it, and when it ends. File cross-repository work as issues there, never as quests or PRs. Record decisions with reasons in the quest's Plan, or in PR `## Decisions` when they span or delete quests.
4. **Land**: commit on `quest-plan/<slug>` (an inline fix on a normal branch), open a draft PR, record the interview's pick in `## Decisions` as a `Maintainer:` entry naming each quest's path, and run `/quest-review`. With no open review decision, run `/quest-merge` unasked if `quest pr ready` did not land it.
