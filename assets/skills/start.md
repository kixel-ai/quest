---
description: Use when claiming and implementing a single ready quest in its own PR. Not for planning new quests or iterating on an already-claimed PR.
guide: Model, Format, Creation, Execution, Summaries, Questions
---

Implement the named quest in its PR:

1. Claim it with `quest start <quest>` (stop and report if refused). If it prints a worktree directory after the PR URL, do all work there. Release with `quest start --release <quest>` if you must stop before pushing work.
2. Implement until complete or blocked, batching known file reads and searches into parallel tool calls, then push and update the PR description.
3. If complete with no open non-followup decisions, run `/quest-review`. Otherwise ask open decisions for this PR (recording answers in PR `## Decisions`) before running `/quest-review`; if unable to prompt, or if work remains unfinished or blocked on an outside condition, keep the PR a draft and list only this PR's open non-followup decisions (`Maintainer:` choice list), remaining work, or external blockers under `## Waiting` (keep follow-up decisions in `## Follow-ups`).
