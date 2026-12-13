---
description: Use when the user says afk or afk soon, to keep non-prompted work running and queue every user prompt for their return. Not for taking decisions on the user's behalf.
guide: Summaries
---

The user is away (triggered by `afk` or `afk soon`). Keep the current session's work going (or run `/quest-run` if idle).
Queue every prompt that would ask the user (decisions, `--accept`, and PRs that require a pick) for their return, and continue everything that needs no prompt (a queued question counts as asked so loops proceed).

- **Allowed**: start ready quests, fix plain bugs, CI failures, and conflicts, add follow-up quests (their decisions stay in `## Waiting`), push to open PRs, run `/quest-review` on PRs without queued `## Waiting` items (`quest ready` drops them), and run `/quest-merge` on existing user picks or, when continuing a `/quest-run` the user started, PRs `/quest-run` auto-merges without asking. Tell dispatched agents the user is away: they take no decision, `--accept`, or merge pick, and stop at `next decide`.
- **Wait for the user** (record as PR `## Waiting` or report as blockers):
  - Any decision (consequential or minor) or `--accept`.
  - Review `next decide` stops: return the PR to draft with the choice, `/quest-advice` among its options, in `## Waiting`.
  - Any PR that `/quest-run` asks before merging, and any new merge pick when `/quest-afk` started `/quest-run` from an idle session or runs outside `/quest-run`.
  - Deleting/deprioritizing quests, closing PRs, taking over stale claims/holds, `/quest-plan`, `/quest-import`, and human-only actions.

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and queue anything unanswered.

On a standing pick's `landing-stopped` handback, auto-dispatch `/quest-iterate` for repairs or `/quest-review` for same-head `unreviewed`, then re-run `/quest-merge` once resolved and landable. Never repeat the watcher's unchanged retry. After two rounds per pick, queue the question. Manual dequeue or another session's hold ends the pick.

Finish with a blocker-only summary (in `## Summaries` style, linked, with options and recommendations; list `Maintainer (PC):` items separately).
Messages adding work amend afk; any other user message ends afk and resumes the session (or `/quest-run` on the blockers).
