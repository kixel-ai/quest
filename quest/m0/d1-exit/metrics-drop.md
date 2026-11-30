# [S] Drop the metrics, judging, and detector tables from D1

## Goal

D1 no longer has the tables that moved into each repository's `Repository` DO: `metric_series`, `metric_points`, `metric_runs`, `test_results`, `test_passes`, `metric_judging`, `metric_verdicts`, `metric_marks`, `test_unfiled`, `test_flakes`, `judged_runs`, `filings`, `bisects`, `bottleneck_reports`, and `bottleneck_targets`.
Nothing reads them from D1 any more, neither the one-time copy nor the raw log's seed. Existing repository objects also drop the nine retired detector tables.

## Plan

- The deploy that shipped the earlier change succeeded at 2026-11-27 12:39 UTC: the source repository Link it in `## Validation`; `## Scheduled` holds the quest a full day past it, in UTC as the dashboard compares dates.
- Before dropping detector tables, verify that a successful `deploy` run on `main` shipped the auto-filer removal. Link that run alongside the metrics move deploy in `## Validation`, as `migrations/AGENTS.md` requires.
- Start no sooner than a day after that deploy, for the reason [index-drop](/quest/m0/d1-exit/index-drop.md) gives: `store.ts`'s catch-up runs on an object's first call at least 10 minutes after its own copy, and a day of sweeps has called every object many times past its window.
- Check first that every repository's object copied and caught up (none logged a failed copy or catch-up since the deploy), and that each object's own `raw_cursors` holds its log's cursor and its `joined/` cursor, so no object view still needs D1's rows to seed.
- Delete `copyMetrics`, `catchUpMetrics`, and the `metrics_moved` table's use in `src/store.ts`, and their call in the `Repository` object; keep the `METRICS` schema, so a new object still creates its tables.
- Stop the raw store seeding these tables of the repository log's object view (`forge.stream`) from D1: a log begun after the drop has no rows from before it. Existing logs keep their seed entries of these tables, which the object view still derives.
- Add a migration dropping the 15 D1 tables and their indexes and triggers. Drop the retired detector tables from existing repository objects as well, keeping `judged_runs` there.

## Scheduled

- 2026-11-29 - a day after the deploy, so every repository's object has copied and caught up
