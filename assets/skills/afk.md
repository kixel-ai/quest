---
description: Use when the user says afk or afk soon (or /quest-run afk, /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Merge picks, Summaries
---

The user is away (triggered by `afk`, `afk soon`, or as an arg on `/quest-run`, `/quest-yolo`, or `/quest-import`). Keep the current session's work going (or run `/quest-run` if idle).
Default to making decisions instead of blocking on user input so work keeps advancing; flag anything uncertain for `/quest-back`.

- **Decide automatically**: pick the recommended or best-supported option for PR/quest `## Waiting` choices, `/quest-import` internal issue triage (`Plan`/`Fix`), approach disagreements, pre-start `quest advise` findings, and quest deletion/deprioritization (never take over another person's stale claim/hold unilaterally). Tell dispatched agents the user is away: take clear, reversible choices themselves, record every AFK decision clearly, and return uncertain calls or hard gates to the coordinator rather than guessing silently.
- **Review locks**: resolve a `next decide` stop by applying the reviewers' ruling, or a redesign via `--new`, prefixing that next `quest review` with `QUEST_AFK_UNLOCK=1` (the CLI allows one AFK unlock until the user's next unlock, and never `--accept`), and record the pick as `AFK (unsure):`.
- **Record every AFK decision** durably so `/quest-back` can audit or relitigate after compaction or in a new session (never use `Maintainer decision:`):
  - **Confident & reversible**: add `- AFK: <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits).
  - **Unsure**: add `- AFK (unsure): <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` on every such PR, since that line is what holds it unmerged (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits). Always mark as unsure: genuine design/trade-off forks, public API/wire/schema choices, scope cuts or deferrals, quest drops, agent-instruction/rule or merge-gate edits (`CODEOWNERS`, `docs/CODEOWNERS`, `.github/`), and anything you aren't sure the user would agree with. Implement the chosen path and finish `/quest-review` to ready so work does not stall.
- **Merge**:
  - When continuing a user-started `/quest-run`, `/quest-yolo`, or `/quest-import` (or carrying an existing user merge pick), auto-merge via `/quest-merge` only when Merge picks' `Auto-merge` rules pass (which exclude unresolved `AFK (unsure)` entries). When `/quest-afk` started `/quest-run` from an idle or unrelated session, take no new merge picks.
  - Hold ready (unmerged) any PR carrying an `AFK (unsure)` decision or hitting an `Ask first` exclusion so `/quest-back` can relitigate before landing.
- **Hard gates (always wait for the user, never auto-decide or auto-merge)**:
  - Review locks AFK cannot resolve (`--accept`, dropping the PR, or a lock on a branch AFK already unlocked): never set `QUEST_USER_ASKED=1`; return the PR to draft with the choice (and `/quest-advice`) in `## Waiting` for `/quest-back`.
  - Untrusted external/non-writer PRs lacking a maintainer takeover pick and live `security-pass clear` (read-only security review per Contributors is still allowed), another person's stale claim/hold takeover, and closing or commenting externally on external/unconfirmed-author `/quest-import` issues (triaging and drafting a held ready `Plan`/`Fix` PR marked `AFK (unsure):` is still allowed).
  - Release PRs (e.g. `release-plz`), irreversible or destructive external actions, and posting outside authorized orgs.
  - Closing PRs (including untracked PRs' close-vs-keep pick) and closing issues `/quest-import` would ask about; leave them open and queue them.
  - Human-only actions (`Maintainer (action):`, `Maintainer (PC):`, logins, secrets, or hardware steps no agent can perform).

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and handle anything unanswered under the rules above.

On a standing pick's `landing-stopped` handback, auto-dispatch `/quest-iterate` for repairs or `/quest-review` for same-head `unreviewed`, then re-run `/quest-merge` once resolved and landable under the merge rules above. Never repeat the watcher's unchanged retry. After two rounds per pick, queue the question. Manual dequeue or another session's hold ends the pick.

Carry existing user picks until they land or hit a hard gate. Finish with a `## Summaries` report noting the AFK run start timestamp (UTC) and grouped into: merged PRs (noting confident `AFK:` decisions), ready PRs held for `/quest-back` (each `AFK (unsure)` decision with choice, alternatives, and recommendation), and hard blockers (`Maintainer (PC):` separate).
Messages adding work or asking for status amend afk; `/quest-back` or an explicit return ends afk and hands off to `/quest-back`.
