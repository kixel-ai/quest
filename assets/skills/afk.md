---
description: Use when the user says afk or afk soon (or /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Summaries
---

The user is away (triggered by `afk`, `afk soon`, or as an arg on `/quest-run`, `/quest-yolo`, or `/quest-import`). Keep the current session's work going (or run `/quest-run` if idle).
Default to making decisions instead of blocking on user input so work keeps advancing; flag anything uncertain for `/quest-back`.

- **Decide automatically**: pick the recommended or best-supported option for PR/quest `## Waiting` choices, `/quest-import` internal issue triage (`Plan`/`Fix`/`Close`), approach disagreements, pre-start `quest advise` findings, untracked PR keep/close, quest deletion/deprioritization, stale claim/hold takeovers, and review lockouts (`next decide` checkpoints and `--accept` on disputed findings, prefixing `QUEST_USER_ASKED=1` for the chosen command when unlocking). Tell dispatched agents the user is away: take clear, reversible choices themselves, record every AFK decision clearly, and return uncertain calls or hard gates to the coordinator rather than guessing silently.
- **Record every AFK decision** durably so `/quest-back` can audit or relitigate after compaction or in a new session (never use `Maintainer decision:`):
  - **Confident & reversible**: add `- AFK: <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` (or `Decided <date> (afk, /quest-afk): ...` in quest `## Plan`), and post an `AFK decision:` PR comment when dispatching PR answers.
  - **Unsure**: add `- AFK (unsure): <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` (or `Decided <date> (afk, unsure, /quest-afk): ...` in quest `## Plan`) and post an `AFK decision (unsure):` comment. Always mark as unsure: genuine design/trade-off forks, public API/wire/schema choices, scope cuts or deferrals, quest drops or PR closes, review lockouts (`next decide`, `--accept`), agent-instruction/rule or merge-gate edits (`CODEOWNERS`, `.github/`), and anything you aren't sure the user would agree with. Implement the chosen path and finish `/quest-review` to ready so work does not stall.
- **Merge**:
  - Auto-merge via `/quest-merge` when checks pass, a counting review covers the head, no hard gate applies, and the PR has no `AFK (unsure)` decision (or already has a user merge pick).
  - Hold ready (unmerged) any PR carrying an `AFK (unsure)` decision so `/quest-back` can relitigate before landing.
- **Hard gates (always wait for the user, never auto-decide or auto-merge)**:
  - Untrusted external/non-writer PRs lacking a maintainer takeover pick and live `security-pass clear` (read-only security review per Contributors is still allowed), and closing or commenting externally on external/unconfirmed-author `/quest-import` issues (triaging and drafting a held ready `Plan`/`Fix` PR marked `AFK (unsure):` is still allowed).
  - Release PRs (e.g. `release-plz`), irreversible or destructive external actions, and posting outside authorized orgs.
  - Human-only actions (`Maintainer (action):`, `Maintainer (PC):`, logins, secrets, or hardware steps no agent can perform).

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and handle anything unanswered under the rules above.

Carry existing user picks until they land or hit a hard gate. Finish with a `## Summaries` report grouped into: merged PRs (noting confident `AFK:` decisions), ready PRs held for `/quest-back` (each `AFK (unsure)` decision with choice, alternatives, and recommendation), and hard blockers (`Maintainer (PC):` separate).
Messages adding work amend afk; `/quest-back` (or any other return message) ends afk and hands off to `/quest-back`.
