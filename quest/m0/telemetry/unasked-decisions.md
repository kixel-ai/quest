# [M] Unasked decision telemetry

## Goal

Each `Agent:` entry under a PR's `## Decisions` reaches Kixel Quest as one unasked `local-choice` `DecisionRecord`, attributed to the session that introduced it (role, harness, model, effort, writer arm and cohort) and its `rulesVersion`, and `quest usage`'s `Decisions asked` readout gains the surfaced vs. unflagged share per category and seat, with N and a Wilson 95% interval.
An entry counts once however many later sessions carry it when they rewrite the body.

Non-goals: storage and views, which the Worker owns; the entries' words, which never leave the host, as with asked decisions.

## Plan

Split 2026-11-30 from the decision telemetry quest, whose asked decisions landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053) and whose escape readout landed in the PR that deleted it.

Why it waits: the store keys a decision by `[repository, harness, session, index]` (`decisionKey` in `src/core/decisions.ts`, which the Worker's `/decisions` rows already key by), and a session's asked decisions number 1, 2, ... in answer order, so an unasked entry has no index of its own without a key change or renumbering.

Agent's choices, whichever key is picked:

- **Who claims an entry:** the body edit that first holds its text, read from the same GitHub `userContentEdits` history the asked decisions read, and the session on this host that was on the PR's branch when that edit landed, within `CLOCK_SKEW`. Each host's sender claims only its own sessions, so a later session that carries the entry verbatim claims nothing, wherever it ran.
- **Ambiguous edits claim nothing, and say so:** two sessions on the branch at the edit; an edit that removes an entry and adds one in its place, which rewords it; and, on a PR with more than the 100 edits read, an entry already in the oldest edit read.
- **An entry removed later still counts:** it was decided unasked, whatever became of it.

Tests: an entry counts once across sessions that rewrite the body; a reworded entry adds none; `quest usage --json` reports the surfaced share per category and seat with N and its interval.

## Waiting

- Maintainer: How should an unasked `Agent:` choice be keyed in Kixel Quest's decision store, which keys every decision by repository, harness, session, and index, with a session's asked decisions numbered 1, 2, ... in answer order?
  - Add surfaced to the key (Recommended) - `decisionKey` and the Worker's row key become repository, harness, session, surfaced, and index, so a session numbers its unasked entries by introduction apart from its asked ones; a key change the Worker ships first, as the telemetry epic orders every post
  - Number both in one sequence - no key change: a session's answers and introduced entries share one index in time order, renumbering the asked decisions already sent, whose stored rows mismatch until each session resends
  - Key by PR and entry - the session field holds the PR and the entry's digest, and every sender derives the actor from the PR's `Implementer:` lines alone, which the telemetry epic plans to move out of PR bodies

## Related

- [Dispute rulings](/quest/m0/telemetry/dispute-rulings.md) - the other decision category the asked capture leaves out
