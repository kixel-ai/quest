---
description: Use when the user says afk or afk soon (or /quest-run afk, /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Advisor & review locks, Merge picks, Summaries
---

The user is away (triggered by `afk`, `afk soon`, or as an arg on `/quest-run`, `/quest-yolo`, or `/quest-import`). Keep the current session's work going (or run `/quest-run` if idle).
Default to making decisions instead of blocking on user input so work keeps advancing; flag the `AFK (unsure)` classes below for `/quest-back`.

- **Actions**: run `quest next --afk --json`; decide each `ask_human` marked `decide`, and hold those marked `hold` for `/quest-back`.
- **Decide automatically**: non-`quest-plan/*`, non-`quest-import/*` PR decisions already auto-resolve per Advisor & review locks — run `quest advise` on close reversible choices not yet advised, follow its `keep`/`revise` verdict instead of overruling it into `AFK (unsure):`, and record advisor-settled picks outside the named `AFK (unsure)` classes below (irreversible/high-blast-radius, direction changes, trust-boundary widenings, scope cuts or deferrals, quest drops) as `- AFK: Advisor: <verdict> — <choice> (<brief rationale>)` rather than `AFK (unsure):` so they auto-merge without waiting for `/quest-back` while staying auditable there. For quest `## Waiting` choices, `quest-plan/*` / `quest-import/*` PR decisions, `/quest-import` internal issue triage (`Plan`/`Fix`), and quest deletion/deprioritization, pick the recommended or best-supported option (never take over another person's stale claim/hold unilaterally); on unsettled drafted `quest-plan/*` / `quest-import/*` PRs with non-obvious design choices, run `quest advise` once, apply its `revise` steps, and record the pick as `- AFK: Advisor: <verdict> — ...` (or `AFK (unsure):` for a named class), still holding unsettled `quest-plan/*` / `quest-import/*` PRs and named `AFK (unsure)` classes per Merge picks for `/quest-back`. Tell dispatched agents the user is away: follow `quest advise` on PR decisions (`revise`/`keep`/`accept`), record every AFK decision clearly, and return hard gates or named `AFK (unsure)` classes to the coordinator rather than guessing silently.
- **Review locks**: on a non-`drop` lock, apply the reviewers' ruling or `--new` with `QUEST_AFK_UNLOCK=1` (once until the user's next unlock), recording the pick as `AFK (unsure):`.
- **Record every AFK decision** durably so `/quest-back` can audit or relitigate after compaction or in a new session (never use `Maintainer decision:`):
  - **Reversible**: add `- AFK: <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits).
  - **Unsure** (only the classes below): add `- AFK (unsure): <choice> — <brief rationale> (alternatives: ...)` to PR `## Decisions` on every such PR, since that line is what holds it unmerged (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits). The classes: irreversible or high-blast-radius changes, dramatic direction changes (overriding a settled plan/goal, major API/wire pivots), trust-boundary/merge-gate widenings (`CODEOWNERS`, weakening required checks, workflow write permissions/secrets), scope cuts or deferrals, quest drops, review-lock unlocks, and external or unconfirmed-author imports. Record any other reversible pick as `AFK:`, however close the call. Implement the chosen path and finish `/quest-review` to ready so work does not stall.
- **Merge**:
  - When continuing a user-started `/quest-run`, `/quest-yolo`, or `/quest-import` (or carrying an existing user merge pick), auto-merge per Merge picks. When `/quest-afk` started `/quest-run` from an idle or unrelated session, take no new merge picks.
  - Hold ready (unmerged) any PR hitting an `Ask first` so `/quest-back` can relitigate before landing.
- **Hard gates (always wait for the user, never auto-decide or auto-merge)**:
  - Review locks AFK cannot resolve (advisor `drop`, disputed `Security pass:`, or any lock needing `--accept` or a second AFK unlock): never set `QUEST_USER_ASKED=1`; return the PR to draft with the choice in `## Waiting` for `/quest-back`.
  - Non-bot external/non-writer PRs lacking a maintainer takeover pick and live `security-pass clear` (read-only security review per Contributors is still allowed), another person's stale claim/hold takeover, and closing or commenting externally on external/unconfirmed-author `/quest-import` issues (triaging and drafting a held ready `Plan`/`Fix` PR marked `AFK (unsure):` is still allowed).
  - Release PRs (e.g. `release-plz`), irreversible or destructive external actions, and posting outside authorized orgs.
  - Closing PRs (including untracked PRs' triage pick) and closing issues `/quest-import` would ask about; leave them open and queue them.
  - Human-only actions (`Maintainer (action):`, `Maintainer (PC):`, logins, secrets, or hardware steps no agent can perform).

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and handle anything unanswered under the rules above.

Handle a standing pick's `landing-stopped` handbacks per Merge picks, under the merge rules above, queuing the question for `/quest-back` instead of asking (also when a repair hits a hard gate).

Carry existing user picks until they land or hit a hard gate. Finish with a `## Summaries` report noting the AFK run start timestamp (UTC) and grouped into: merged PRs (noting confident `AFK:` decisions), ready PRs held for `/quest-back` (each `AFK (unsure)` decision with choice, alternatives, and recommendation), and hard blockers (`Maintainer (PC):` separate).
Messages adding work or asking for status amend afk; `/quest-back` or an explicit return ends afk and hands off to `/quest-back`.
