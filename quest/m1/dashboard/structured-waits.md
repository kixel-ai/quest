# [S] Persist structured wait metadata on PRs and quests

## Goal

Persist the structured wait metadata (`party`, `kind`, `pc`, `text`, `choices`) that `quest-core`'s `handBackWaits` and `waits` parsers already extract on `pulls` and `quest_snapshots` in ClickHouse, expose `wait_items` and `maintainer_waiting` on `v_pulls`, `v_open_prs`, and `v_quests`, and backfill existing open PRs from their stored `pulls.body` so the dashboard can separate human-blocking Maintainer decisions/actions from outside/agent waits without text heuristics.

Non-goals: changing the Markdown `## Waiting` format in `quest-core`, altering existing `waits Array(String)` callers, or changing dashboard UI rendering.

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`): ✅ store structured wait metadata (`party`, `kind`, `pc`, `text`, `choices`) from `quest-core`'s existing `handBackWaits`/`waits` parser (rejected: storing only split plain-text arrays; keeping plain text and sorting only by ready vs draft).

- Add an expand-safe ClickHouse migration under `packages/server/migrations/` adding:
  - `wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String))` (where `choices` is JSON-encoded `Choice[]` for `decision` waits and `'[]'` otherwise) to `pulls` and `quest_snapshots`, keeping the existing `waits Array(String)` column intact for existing queries and `server-skew` compatibility.
  - Updated `v_pulls`, `v_open_prs`, and `v_quests` exposing `wait_items` and `maintainer_waiting` (`arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', wait_items)`).
- Update `packages/server/src/shared/webhook.ts` (`handBackWaits(body)`) and `packages/server/src/shared/tree.ts` (`waits(doc)`) to serialize both `waits` (text strings) and `wait_items` (structured tuples) instead of discarding `party`, `kind`, `pc`, and `choices`.
- Re-parse `wait_items` from stored `body` for existing open PRs in `packages/server/src/backfill.ts` (or a small idempotent backfill helper called during PR seed/reconcile) so open PRs ingested before this migration do not stay uncategorized until their next GitHub edit.
- Add unit and ClickHouse integration tests in `packages/server/test/` covering:
  - Maintainer decision waits (with multiple choices and one `recommended: true`), Maintainer action waits, Maintainer PC waits, and outside-party waits on both PRs and quests.
  - `maintainer_waiting` counts on `v_open_prs` and `v_quests` matching `onMaintainer` from `quest-core`.
  - Round-tripping existing `pulls.body` rows into `wait_items`.
- Verification: `just check`, `just test`, and `server-skew` pass.
