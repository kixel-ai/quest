---
description: Use to claim and implement one ready quest in its own PR. Not for planning quests or iterating on a claimed PR.
guide: Model, Format, Creation, Execution, Workspace checkpoint, PR hygiene, Questions, Summaries
---

1. Run any briefed routing command verbatim first. Claim the quest with `quest start <quest>` (`--cleared` only once every `## Waiting` item on it and its epics is an outside wait you verified cleared; delete those items in the PR). Stop if refused, and work in the worktree it prints. Run `quest start --abort <quest>` only if you stop before doing any work.
2. Implement until complete or blocked. You are blocked once the same check or approach fails twice with no new understanding: stop varying it, and hand it back as an open decision with what you tried and a recommendation.
3. When complete with no open decision, push, update the PR body, and run `/quest-review`. Otherwise run `quest pr hold <pr> --takeover=starter --checkpoint "<blocker>"`, leaving only this PR's decisions in `## Waiting`.
