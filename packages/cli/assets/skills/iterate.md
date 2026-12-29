---
description: Use to update an open PR, settling decisions, fixing checks or conflicts, or addressing review findings. Not for new quests or landing a ready PR.
guide: Format, Creation, Execution, Workspace checkpoint, PR hygiene, Contributors, Summaries
skills: grill
---

Own the PR (argument, plus any extra text as user feedback) until it is landable.

1. **Hold**: run `quest pr hold <pr>` (with `--takeover=starter` for a starter-held draft only after your delegate finished or the user approved). It turns GitHub auto-merge off. Stop if refused. Use `QUEST_USER_ASKED=1 quest pr hold <pr> --interrupt-queue` only when the user asks to cancel a merge-queue build. On another contributor's PR with a takeover pick, run `quest takeover <pr>` and continue on the replacement. Use a detached checkout if another worktree holds the branch.
2. **Assess**: run `quest pr status <pr>`, read the PR, quest, and reviews, and judge the approach before editing.
3. **Decide and fix**: decide unflagged internal details directly (`quest pr decide <pr> --by agent`, consulting `quest models M --role advice` if unsure). Settle consequential open decisions (`## Waiting`, consequential `## Review` items, feedback) via grill, checking settled `## Waiting` items off as `- [x]`, and record every `## Review` item's answer with `QUEST_USER_ASKED=1 quest pr decide <pr> --by maintainer` for the user's answer (or `quest pr decide <pr> --by orchestrator` when permitted) citing `path:line`. Fix conflicts, failing checks, and real findings (decline the rest in one line), and answer the `signal` lines `quest pr status` prints. Once the same check or approach fails twice with no new understanding, stop varying it and ask, with what you tried and a recommendation.
4. **Finish**: when complete with no user decision open, run `/quest-review`. Otherwise follow Workspace checkpoint, and release the hold (`quest pr release <pr>`) whenever you stop. Never run `/quest-merge`.
