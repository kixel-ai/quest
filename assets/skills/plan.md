---
description: Use when the user invokes /quest-plan, asks to plan a quest, or wants unsettled work scoped and split into quests. Not for implementing an existing quest.
guide: Model, Format, Creation, Summaries
skills: grill
---

1. **Search first**: check the quest tree, git history for deleted quests, open PRs touching `quest/`, and related repos' quest trees by affected code/behavior (not just keywords). Surface overlaps in round one.
2. **Interview** with the grill skill. Round one confirms only the one-sentence Goal (outcome, why, non-goals), including `"Drop"` as an option.
3. **Structure & write**: choose quest splits, epics, edits to existing quests, and milestones yourself (showing sizes, milestones, and rationale in the summary). Record settled decisions and reasons in each quest's Plan (or PR `## Decisions` when deleting a quest); a decision spanning several quests goes in the PR's `## Decisions` and each affected quest's Plan, never as a dated log in a milestone or epic README, which records only decisions about its own Goal and Plan. Name the culprit PR in fix quests when known.
   - **Recurring work**: state in the Plan where the next run goes, what gates it (`Scheduled` date or a gate quest requiring the finished milestone), what it delivers/carries forward, and when recurrence ends. Shipped audits (`quest audit`) recur via `quest init` (remove from `## Skipped audits` if needed).
   - **Cross-repo work**: write no quests or PRs in other repositories. Search the target repository's open issues and file one there (as `quest context` says), linking it in a `## Waiting` item here only when work here blocks on it.
4. **Land**: commit on `quest-plan/<slug>`, open a draft PR, run `/quest-review`, and unless review leaves decisions open, skip the pick prompt and run `/quest-merge` (the interview is the pick).
