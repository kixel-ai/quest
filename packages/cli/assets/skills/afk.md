---
description: Use when the user says afk or afk soon (or /quest-run afk, /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Merge picks, Questions, Summaries
---

The user is away. Clear any running `quest wait decisions` (`waiting: false`, and stop it), keep the session's work going (or run `/quest-run` if idle), and drive `quest next --afk --json`: decide each `ask_human` marked `decide`, and hold those marked `hold` for `/quest-back`. Tell dispatched agents the user is away and to return hard gates and unsure classes to you.

- **Decide**: pick the recommended or best-supported option for quest and PR waits, plan and import design choices, and internal `/quest-import` triage. Record each with `quest pr decide <pr> --by afk --text '<choice> — <why> (alternatives: ...)'`, plus `Decided <date> (afk, /quest-afk): ...` in the quest's `## Plan` for quest edits. Never write `Maintainer decision:`.
- **Unsure**: use `--by afk-unsure`, which holds the PR unmerged, only for irreversible or high-blast-radius changes, dramatic changes of direction, wider trust boundaries, scope cuts or deferrals, quest drops, a first review lock, and external or unconfirmed-author imports. Still finish `/quest-review` to ready.
- **Hard gates**, always held for `/quest-back`: decisions `quest review` flagged (leave them in `## Review`), `quest review accept` (never pass `--user-asked`), disputed `Security pass:` findings, and a second review lock (return the PR to draft with the choice as a `Maintainer (action):` wait); uncleared external PRs, another person's stale claim or hold, releases, destructive external actions, closing PRs or issues, external comments, and human-only steps.
- **Merge** per Merge picks when continuing a loop or pick the user started. When `/quest-afk` started `/quest-run` itself, take no merge picks: workers run `quest pr ready --keep-hold`, then release. Hold ready any PR that hits an `Ask first`, and queue `landing-stopped` questions for `/quest-back`.

For `afk soon`, batch-ask all pending questions first. End with the UTC start time, merged PRs with their `AFK:` decisions, PRs held for `/quest-back` (choice, alternatives, recommendation), and hard blockers. Messages that add work or ask for status amend afk; an explicit return runs `/quest-back`. Once nothing is actionable or landing, cancel any recurring timer or cron you set and stop.
