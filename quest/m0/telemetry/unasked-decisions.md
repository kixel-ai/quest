# [M] Unasked decision telemetry

## Goal

Each `Agent:` entry under a PR's `## Decisions` reaches Kixel Quest as one unasked `local-choice` `DecisionRecord`, attributed to the session that introduced it (role, harness, model, effort, writer arm and cohort) and its `rulesVersion`, and `quest usage`'s `Decisions asked` readout gains the surfaced vs. unflagged share per category and seat, with N and a Wilson 95% interval.
An entry counts once however many later sessions carry it when they rewrite the body.

Non-goals: storage and views, which `packages/server` and ClickHouse own; the entries' words, which never leave the host, as with asked decisions.

## Plan

Split 2026-11-30 from the decision telemetry quest, whose asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053) and whose escape readout landed in the PR that deleted it.

The store keys a decision by `[repository, harness, session, surfaced, index]` (`decisionKey` in `packages/core/src/core/decisions.ts`, which ClickHouse's `decisions` table keys by too), and a session's asked decisions number 1, 2, ... in answer order, so its unasked entries number 1, 2, ... by introduction apart from them.

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)):

- Key? ✅ Add `surfaced` to the decision key, so a session numbers its unasked entries 1, 2, ... by introduction apart from its asked ones. The key change lands expand-then-contract ([decision schema](/quest/m0/telemetry/decision-schema.md)) (rejected: one index sequence shared with asked decisions, which renumbers those already sent; keying by PR and entry, with the actor read from `Implementer:` lines planned to leave PR bodies; dropping the quest).
- Consent? ✅ Unasked decision records, like asked ones, are sent only under the default-off opt-in (rejected: leaving them outside the opt-in). Amended 2026-12-01 in [push-first ingest](https://github.com/kixel-ai/quest/pull/1258): once `quest login` and its signed-in transcript uploads are retired, this default-off opt-in lives in `$XDG_CONFIG_HOME/quest/config.json` (`decisions`, configured via `quest setup --decisions` / `--no-decisions`) rather than `login.json.transcripts`.

Agent's choices:

- **Who claims an entry:** the body edit that first holds its text, read from the same GitHub `userContentEdits` history the asked decisions read, and the session on this host that was on the PR's branch when that edit landed, within `CLOCK_SKEW`. Each host's sender claims only its own sessions, so a later session that carries the entry verbatim claims nothing, wherever it ran.
- **Ambiguous edits claim nothing, and say so:** two sessions on the branch at the edit; an edit that removes an entry and adds one in its place, which rewords it; and, on a PR with more than the 100 edits read, an entry already in the oldest edit read.
- **An entry removed later still counts:** it was decided unasked, whatever became of it.
- **The sender's first-sent cache** (`unsent` and `firstSent` in `packages/cli/src/decisions.ts`) keys by surfacing too, so an unasked entry at index 1 never reads as the asked decision already sent at that index.

Tests: an entry counts once across sessions that rewrite the body; a reworded entry adds none; `quest usage --json` reports the surfaced share per category and seat with N and its interval.

## Required

- [Drop unproduced decision fields](/quest/m0/telemetry/decision-schema.md) - waits on ClickHouse `POST /ingest/decisions` keying decisions by `surfaced`, so an unasked entry never replaces an asked decision of the same index, and stops sending the fields an unasked entry would otherwise carry

## Related

- [Dispute rulings](/quest/m0/telemetry/dispute-rulings.md) - the other decision category the asked capture leaves out
