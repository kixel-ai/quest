---
description: Use when the user asks to plan a quest or scope unsettled work into quests. Not for implementing an existing quest.
guide: Model, Format, Creation, Summaries
skills: grill
---

1. **Search first**: check the quest tree, git history for deleted quests, open PRs touching `quest/`, and related repos' quest trees (including any listed upstreams and downstreams) and affected consumers by affected code/behavior (not just keywords). Surface overlaps and upstream/downstream impact in round one.
2. **Interview** with the grill skill. Round one confirms only the one-sentence Goal (outcome, why, non-goals), including `"Drop"` as an option. When the user asks to prototype an empirical or UX fork, build quick throwaway variants (2-3 when useful) in a throwaway worktree and show observed results before they pick and the Plan locks. Before locking an open approach, look for a 10x alternative to an incremental patch (deleting a layer, consolidating into one shared core, inverting the data model, or making the bug class unrepresentable) and offer it when it clearly wins long-term, proposing a throwaway spike when its payoff is uncertain.
3. **Structure & write**: choose quest splits, epics, edits to existing quests, and milestones yourself (showing sizes, milestones, and rationale in the summary). Drop work not ready to design now instead of creating a quest or open issue (re-file an issue once it is ready to plan). Record settled decisions and reasons in each affected quest's Plan, and those spanning several quests or deleting one in PR `## Decisions`, never as a log in a milestone or epic README; name the culprit PR in fix quests when known.
   - **Recurring work**: state in the Plan where the next run goes, what gates it (`Scheduled` date or a gate quest requiring the finished milestone), what it delivers/carries forward, and when recurrence ends.
   - **Cross-repo work**: write no quests or PRs in other repositories. Search the target repository's open issues and file one there (as `quest context` says), linking it in a `## Waiting` item here only when work here blocks on it.
4. **Land**: commit on `quest-plan/<slug>`, open a draft PR, run `/quest-review`, and unless review leaves decisions open, skip the pick prompt and run `/quest-merge` (the interview is the pick).
