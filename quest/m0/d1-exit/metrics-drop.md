# [XS] Drop the metrics, judging, and detector tables from D1

## Goal

D1 no longer has the tables that moved into each repository's `Repository` DO: `metric_series`, `metric_points`, `metric_runs`, `test_results`, `test_passes`, `metric_judging`, `metric_verdicts`, `metric_marks`, `test_unfiled`, `test_flakes`, `judged_runs`, `filings`, `bisects`, `bottleneck_reports`, and `bottleneck_targets`.

## Plan

- [#1085](https://github.com/kixel-ai/quest/pull/1085) stopped every read of these tables (the one-time copy and catch-up, the raw log's seed, and `views.rebuild`); per `migrations/AGENTS.md`, the drop waits for a successful `deploy` run on `main` that shipped it. Link that run in `## Validation`.
- Add a migration, numbered after the newest on `main`, dropping the 15 tables and their indexes and the `judged_by_queue` trigger. #1085 checked in production D1 that none of those indexes or triggers belongs to another table, and that foreign keys from these tables point only to `repositories`; recheck both before dropping. Drop `metric_points` before `metric_series` and `bottleneck_targets` before `bottleneck_reports`; #1085's removed `0042_drop_metrics.sql` (`git show 818f0ba1:packages/web/migrations/0042_drop_metrics.sql`) is a starting point.

## Waiting

- kixel-ai/quest: a successful `deploy` run on `main` that shipped [#1085](https://github.com/kixel-ai/quest/pull/1085); check `gh run list --repo kixel-ai/quest --workflow deploy.yml --branch main` for a successful run at or after its merge commit
