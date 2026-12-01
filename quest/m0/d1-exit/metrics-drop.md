# [XS] Drop the metrics, judging, and detector tables from D1

## Goal

D1 no longer has the tables that moved into each repository's `Repository` DO: `metric_series`, `metric_points`, `metric_runs`, `test_results`, `test_passes`, `metric_judging`, `metric_verdicts`, `metric_marks`, `test_unfiled`, `test_flakes`, `judged_runs`, `filings`, `bisects`, `bottleneck_reports`, and `bottleneck_targets`.

## Plan

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this remainder quest, including its check that no pre-#1085 Durable Object version is still live (rejected: dropping it and leaving the 15 tables in D1).

- [#1085](https://github.com/kixel-ai/quest/pull/1085) stopped every read of these tables (the one-time copy and catch-up, the raw log's seed, and `views.rebuild`); per `migrations/AGENTS.md`, the drop waits for a successful `deploy` run on `main` that shipped it. Link that run in `## Validation`.
- Older Durable Objects keep running a version from before #1085, which can still seed a new log from these tables, until `scripts/deploy.ts`'s live set drops it (an hour or more past its successor). Before adding the migration, check that no version older than #1085's commit is still live, the way `scripts/rollout.ts` decides; the deploy applies migrations before uploading, so a later deploy alone does not ensure it.
- Add a migration, numbered after the newest on `main`, dropping the 15 tables and their indexes and the `judged_by_queue` trigger. #1085 checked in production D1 that none of those indexes or triggers belongs to another table, and that foreign keys from these tables point only to `repositories`; recheck both before dropping. Drop `metric_points` before `metric_series` and `bottleneck_targets` before `bottleneck_reports`; #1085's removed `0042_drop_metrics.sql` ([0042_drop_metrics.sql](https://github.com/kixel-ai/quest/blob/818f0ba1d1ac4080d09e9a0034d0c4099a055698/packages/web/migrations/0042_drop_metrics.sql), kept by the PR's refs) is a starting point.

Decided 2026-12-01 (maintainer, /quest-run): ✅ the deploy wait is met. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) succeeded on public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has #1085's merge commit `b434b02e1d115d414387ac5c6a9dcf6a832894a7` as an ancestor, and Worker version `beb49741-6525-47f4-8643-bd97586daa62` has served production since 2026-12-01 00:07:47Z. Link that run in `## Validation`. The live-set check above still gates the migration.
