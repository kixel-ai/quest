---
description: Use when the user says afk or afk soon to keep non-decision work running while away, queueing decisions and merge picks for their return. Not for unattended merging.
guide: Summaries
---

The user is away (triggered by `afk` or `afk soon`). Keep the current session's work going (or run `/quest-run` if idle).
Take no decision, no `--accept`, and no merge pick of your own: queue each for the user's return and continue work that needs none (a queued question counts as asked so loops proceed).

- **Allowed**: start ready quests, fix plain bugs, CI failures, and conflicts, push to open PRs, and run `/quest-review` on PRs without queued `## Waiting` items (`quest ready` drops them). Tell dispatched agents the user is away: they take no decision, `--accept`, or merge pick, and run no `quest advise` and apply no advice.
- **Wait for the user** (record as PR `## Waiting` or report as blockers):
  - Any decision (consequential or minor) or `--accept`; follow-up decisions stay in their quest for the pick round.
  - Review `next decide` stops: run no `quest advise` and apply no advice; return the PR to draft with the choice in `## Waiting`.
  - Any new merge pick: run `/quest-merge` only for picks the user already gave (including `soon` answers); `/quest-run`'s standing pick waits for their return. Never implement a follow-up in place of its quest.
  - Deleting/deprioritizing quests, closing PRs, taking over stale claims/holds, `/quest-plan`, and human-only actions.

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and queue anything unanswered.

Carry existing user picks until they land or need input. Finish with a blocker-only summary (linked, with options and recommendations; list `Maintainer (PC):` items separately).
Messages adding work amend afk; any other user message ends afk and resumes the session (or `/quest-run` on the blockers).
