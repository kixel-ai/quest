---
description: Use when the user says afk or afk soon (or /quest-run afk, /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Summaries
---

The user is away (triggered by `afk`, `afk soon`, or as an arg on `/quest-run`, `/quest-yolo`, or `/quest-import`). Keep the current session's work going (or run `/quest-run` if idle).
Default to making decisions instead of blocking on user input so work keeps advancing; flag anything uncertain for `/quest-back`.

- **Decide automatically**: pick the recommended or best-supported option for PR/quest `## Waiting` choices, `/quest-import` internal issue triage (`Plan`/`Fix`/`Close`), approach disagreements, pre-start `quest advise` findings, quest deletion/deprioritization, and untracked PR closes (never post `Kept:` under AFK; never take over another person's stale claim/hold unilaterally). Tell dispatched agents the user is away: take clear, reversible choices themselves, record every AFK decision clearly, and return uncertain calls or hard gates to the coordinator rather than guessing silently.
- **Record every AFK decision** durably so `/quest-back` can audit or relitigate after compaction or in a new session (never use `Maintainer decision:`):
  - **Confident & reversible**: add `- AFK: <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits), and post an `AFK decision:` PR comment when dispatching PR answers.
  - **Unsure**: add `- AFK (unsure): <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` on every such PR, since that line is what holds it unmerged (plus `Decided <date> (afk, unsure, /quest-afk): ...` in quest `## Plan` for quest edits), and post an `AFK decision (unsure):` comment. Always mark as unsure: genuine design/trade-off forks, public API/wire/schema choices, scope cuts or deferrals, quest drops or PR closes, agent-instruction/rule or merge-gate edits (`CODEOWNERS`, `docs/CODEOWNERS`, `.github/`), and anything you aren't sure the user would agree with. Implement the chosen path and finish `/quest-review` to ready so work does not stall.
- **Merge**:
  - When continuing a user-started `/quest-run`, `/quest-yolo`, or `/quest-import` (or carrying an existing user merge pick), auto-merge via `/quest-merge` only when `/quest-run`'s `Auto-merge` rules pass (honoring `CONTRIBUTING.md` opt-out, manual-dequeue stop, head re-verification, and every `Ask first` exclusion—including standalone `quest-plan/*` and `quest-import/*` PRs, untracked feature/API PRs, agent-instruction/merge-gate edits, findings, and verification gaps) and the PR has no unresolved `AFK (unsure)` entry. When `/quest-afk` started `/quest-run` from an idle or unrelated session, take no new merge picks.
  - Hold ready (unmerged) any PR carrying an `AFK (unsure)` decision or hitting an `Ask first` exclusion so `/quest-back` can relitigate before landing.
- **Hard gates (always wait for the user, never auto-decide or auto-merge)**:
  - Review lockouts (`next decide` checkpoints and `--accept` on disputed findings): never set `QUEST_USER_ASKED=1` without the user; return the PR to draft with the choice (and `/quest-advice`) in `## Waiting` for `/quest-back`.
  - Untrusted external/non-writer PRs lacking a maintainer takeover pick and live `security-pass clear` (read-only security review per Contributors is still allowed), another person's stale claim/hold takeover, and closing or commenting externally on external/unconfirmed-author `/quest-import` issues (triaging and drafting a held ready `Plan`/`Fix` PR marked `AFK (unsure):` is still allowed).
  - Release PRs (e.g. `release-plz`), irreversible or destructive external actions, and posting outside authorized orgs.
  - Human-only actions (`Maintainer (action):`, `Maintainer (PC):`, logins, secrets, or hardware steps no agent can perform).

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and handle anything unanswered under the rules above.

Carry existing user picks until they land or hit a hard gate. Finish with a `## Summaries` report noting the AFK run start timestamp (UTC) and grouped into: merged PRs (noting confident `AFK:` decisions), ready/closed PRs held or flagged for `/quest-back` (each `AFK (unsure)` decision with choice, alternatives, and recommendation), and hard blockers (`Maintainer (PC):` separate).
Messages adding work amend afk; `/quest-back` (or any other return message) ends afk and hands off to `/quest-back`.
