# [S] Persist structured wait metadata on PRs and quests

## Goal

Persist the structured wait metadata (`party`, `kind`, `pc`, `text`, `choices`) that `quest-core`'s `handBackWaits` and `waits` parsers already extract on `pulls` and `quest_snapshots` (plus `afk_unsure` on `pulls`) in ClickHouse, expose `wait_items`, `maintainer_waiting`, and `afk_unsure` on `v_pulls`, `v_open_prs`, and `v_quests`, and allow `syncTree` to force-resnapshot current quest trees alongside open PRs so quiet repositories and pre-existing open PRs do not miss maintainer blockers.

Non-goals: changing the Markdown `## Waiting` format in `quest-core` or changing dashboard UI rendering.

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`): ✅ store structured wait metadata (`party`, `kind`, `pc`, `text`, `choices`) from `quest-core`'s existing `handBackWaits`/`waits` parser (rejected: storing only split plain-text arrays; keeping plain text and sorting only by ready vs draft).

- Add a ClickHouse migration under `packages/server/migrations/` adding:
  - `wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String))` (where `choices` is JSON-encoded `Choice[]` for `decision` waits and `'[]'` otherwise) to `pulls` and `quest_snapshots`, and `afk_unsure Bool DEFAULT false` to `pulls`.
  - Updated `v_pulls`, `v_open_prs`, and `v_quests` exposing `wait_items`, `maintainer_waiting` (`arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', wait_items)`), `afk_unsure` (on PR views), and computing `waits` as `if(empty(wait_items), waits, arrayMap(w -> tupleElement(w, 'text'), wait_items))` (with `waiting` as its length) so pre-migration closed/merged PRs retain their historical `waits` for `v_routing.handed_back` while newly written rows have one canonical source of truth (`wait_items`, with `waits: []`).
- Update `packages/server/src/shared/webhook.ts` (`pullRow`, using `handBackWaits(body)` and `afkUnsure(body)`, and `pullEvent` recording `waiting: row.wait_items.length`) and `packages/server/src/shared/tree.ts` (`writeTree`, using `waits(doc)`) to populate `wait_items` (writing `waits: []`, plus `afk_unsure` on `pulls`).
- In `packages/server/src/shared/sync-tree.ts`, add a `force` option to `snapshot()` (default `false` for webhook deliveries; `true` when `syncTree` runs) so re-running the existing `sync-tree` seed refreshes both every open PR (via `pullRow`) and each repository's current quest tree even when the latest commit SHA is already stored in `quest_trees` (solving quiet repos with standing maintainer waits without touching the retiring `backfill.ts`).
- Add unit and ClickHouse integration tests in `packages/server/test/` covering:
  - Maintainer `decision` waits (with choices and one `recommended: true`), Maintainer `prose` waits (free-form questions without choice bullets), Maintainer `action` / `pc` waits, and outside-party waits on both PRs and quests.
  - `maintainer_waiting` and `afk_unsure` on `v_open_prs` and `v_quests` matching `onMaintainer` and `afkUnsure` from `quest-core`.
  - `snapshot(..., { force: true })` overwriting an already-stored commit's `quest_snapshots` rows with populated `wait_items`.
- Verification: `just check` and `just test` pass.
