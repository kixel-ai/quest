---
description: Use when the user invokes /quest-plan, asks to plan a quest, or wants unsettled work scoped and split into quests. Not for implementing an existing quest.
guide: Model, Format, Creation, Summaries
skills: grill
---

1. **Search first**: check the quest tree, git history for deleted quests, open PRs touching `quest/`, and related repos' quest trees by affected code/behavior (not just keywords). Surface overlaps in round one.
2. **Interview** with the grill skill. Round one confirms only the one-sentence Goal (outcome, why, non-goals), including `"Drop"` as an option.
3. **Structure & write**: choose quest splits, epics, edits to existing quests, and milestones yourself (showing sizes, milestones, and rationale in the summary). Record settled decisions and reasons in each quest's Plan (or PR `## Decisions` when deleting a quest), and name the culprit PR in fix quests when known.
   - **Recurring work**: state in the Plan where the next run goes, what gates it (`Scheduled` date or a gate quest requiring the finished milestone), what it delivers/carries forward, and when recurrence ends. Shipped audits (`quest audit`) recur via `quest init` (remove from `## Skipped audits` if needed).
   - **Cross-repo work**: when the settled plan spans sibling repositories checked out locally with a `quest/` tree and write access, also write their corresponding quests in isolated worktrees (adding `## Waiting` only on whichever quest actually depends on prerequisite work in another repository, leaving independently landable work unblocked); leave repositories without a local checkout, a `quest/` tree, or write access in `## Follow-ups`.
4. **Land**: commit on `quest-plan/<slug>`, open a draft PR, run `/quest-review`, and unless review leaves decisions open, skip the pick prompt and run `/quest-merge` (the interview is the pick). Run this landing flow for every sibling repository planned in step 3 as well.
