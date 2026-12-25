---
description: Use when the user says afk or afk soon (or /quest-run afk, /quest-yolo afk, /quest-import afk), to keep work running by making decisions automatically and flagging uncertain ones for /quest-back. Not for ending afk or relitigating past decisions.
guide: Merge picks, Summaries
---

The user is away (triggered by `afk`, `afk soon`, or as an arg on `/quest-run`, `/quest-yolo`, or `/quest-import`). Keep the current session's work going (or run `/quest-run` if idle).
Default to making decisions instead of blocking on user input so work keeps advancing; flag the `AFK (unsure)` classes below for `/quest-back`. Clear any running `quest wait --decisions` (`t3_background_wait` `waiting: false` and stop the task).

- **Actions**: run `quest next --afk --json`; decide each `ask_human` marked `decide`, and hold those marked `hold` for `/quest-back`.
- **Decide automatically**: for quest and PR `## Waiting` choices, open `quest-plan/*` / `quest-import/*` design choices, `/quest-import` internal issue triage (`Plan`/`Fix`), and quest deletion/deprioritization, pick the recommended or best-supported option (never take over another person's stale claim/hold unilaterally), still holding unsettled `quest-plan/*` / `quest-import/*` PRs per Merge picks. Tell dispatched agents the user is away: record every AFK decision clearly, and return hard gates or `AFK (unsure)` classes to the coordinator rather than guessing silently.
- **Review locks** (`review_lock`, an online reviewer still unsatisfied after three rounds): settle one once as `AFK (unsure):`.
- **Record every AFK decision** durably so `/quest-back` can audit or relitigate after compaction or in a new session (never use `Maintainer decision:`):
  - **Reversible**: `quest pr decide <pr> --by afk --text '<choice> — <brief rationale> (alternatives: ...)'` (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits).
  - **Unsure** (only the classes below): the same with `--by afk-unsure` on every such PR, since that line is what holds it unmerged (plus `Decided <date> (afk, /quest-afk): ...` in quest `## Plan` for quest edits). The classes: irreversible or high-blast-radius changes, dramatic direction changes (overriding a settled plan/goal, major API/wire pivots), trust-boundary/merge-gate widenings (`CODEOWNERS`, weakening required checks, workflow write permissions/secrets), scope cuts or deferrals, quest drops, review locks, and external or unconfirmed-author imports. Record any other reversible pick as `AFK:`, however close the call. Implement the chosen path and finish `/quest-review` to ready so work does not stall.
- **Merge**:
  - When continuing a user-started `/quest-run`, `/quest-yolo`, or `/quest-import` (or carrying an existing user merge pick), auto-merge per Merge picks. When `/quest-afk` started `/quest-run` from an idle or unrelated session, take no new merge picks and have workers run `quest ready --no-land`, then release the hold.
  - Hold ready (unmerged) any PR hitting an `Ask first` so `/quest-back` can relitigate before landing.
- **Hard gates (always wait for the user, never auto-decide or auto-merge)**:
  - Decisions `quest review` flagged: leave them in `## Review`, never `## Waiting`.
  - Accepting `quest review` findings (`--accept`), disputed `Security pass:` findings, and a second review lock: never set `QUEST_USER_ASKED=1`; return the PR to draft with the choice as a `Maintainer (action):` item in `## Waiting`, since a plain `Maintainer:` one comes back marked `decide`.
  - Non-bot external/non-writer PRs lacking a maintainer takeover pick and live `security-pass clear` (read-only security review per Contributors is still allowed), another person's stale claim/hold takeover, and closing or commenting externally on external/unconfirmed-author `/quest-import` issues (triaging and drafting a held ready `Plan`/`Fix` PR marked `AFK (unsure):` is still allowed).
  - Release PRs (e.g. `release-plz`), irreversible or destructive external actions, and posting outside authorized orgs.
  - Closing PRs (including untracked PRs' triage pick) and closing issues `/quest-import` would ask about; leave them open and queue them.
  - Human-only actions (`Maintainer (action):`, `Maintainer (PC):`, logins, secrets, or hardware steps no agent can perform).

For `afk soon`, batch-ask all pending questions now (like `/quest-run`'s `"decisions"`), act on the answers, then continue afk and handle anything unanswered under the rules above.

Handle a standing pick's `landing-stopped` handbacks per Merge picks, under the merge rules above, queuing the question for `/quest-back` instead of asking (also when a repair hits a hard gate).

Carry existing user picks until they land or hit a hard gate. Finish with a `## Summaries` report noting the AFK run start timestamp (UTC) and grouped into: merged PRs (noting confident `AFK:` decisions), ready PRs held for `/quest-back` (each `AFK (unsure)` decision with choice, alternatives, and recommendation), and hard blockers (`Maintainer (PC):` separate).
Messages adding work or asking for status amend afk; `/quest-back` or an explicit return ends afk and hands off to `/quest-back`.
