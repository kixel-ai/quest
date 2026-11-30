# [S] Drop the repository index's tables from D1

## Goal

D1 no longer has the index tables that moved into each repository's `Repository` DO: `quests`, `pulls`, `prompts`, `prompt_defers`, `claims`, `card_skips`, `card_answers`, `taps`, `own_pulls`, `merge_intents`, `pull_heads`, and `quest_history`.
Nothing reads them from D1 any more, the one-time copy included.

## Plan

- A successful `deploy` run on `main` shipped the earlier change at 2026-11-27 05:48 UTC: the source repository Link it in `## Validation`, as `migrations/AGENTS.md` requires.
- Start no sooner than a day after that deploy, which `## Scheduled` enforces. `store.ts`'s catch-up runs on an object's first call at least 10 minutes after its own copy, not the deploy, and an object may first copy only at a sweep up to 15 minutes in; a day of 15-minute sweeps has called every repository's object many times past its window.
- Check first that every repository's object copied and caught up: none logged a failed copy or catch-up since the deploy.
- Delete the copy and catch-up in `src/store.ts` (`copy`, `catchUp`, `OUTSIDE`, `WINDOW`, `SKEW`, `value`, and the `index_moved` table's use) and the `Repository` object's call to it (`#caughtUp` and `#catchingUp`); keep `open`, so a new object still creates its tables. ([metrics-drop](/quest/m0/d1-exit/metrics-drop.md) removes `metricsDue` and `catchUpMetrics`'s use of `WINDOW` and `value` first.)
- Add a migration dropping the 12 tables and their indexes and triggers.

## Required

- [Drop the metrics, judging, and detector tables from D1](/quest/m0/d1-exit/metrics-drop.md) - removes `metricsDue` and `catchUpMetrics` before deleting shared `WINDOW` and `value` helpers

## Scheduled

- 2026-11-29 - the first UTC day after a full day since #197's deploy (05:48 UTC on 2026-11-27), so every repository's object has copied and caught up
