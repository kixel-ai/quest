# [S] Drop the merge queue's D1 tables and the Queue object

## Goal

D1 no longer has the merge queue's tables, which moved into each repository's `Repository` DO: `queues`, `queue_entries`, `queue_candidates`, `queue_drops`, and `own_stretches`, with their indexes and the `workflow_drop` trigger.
The retired `Queue` Durable Object class and its binding are deleted.

## Plan

- [The prerequisite PR](https://github.com/kixel-ai/quest/pull/1093) removes the D1 queue copy and the calls to the legacy `Queue` object.
- Verify that at least 24 hours have passed since the successful deploy on `main` that shipped the prerequisite, allowing older Workers and legacy queue alarms to drain. Link the run in the drop PR's `## Validation`, as `packages/web/migrations/AGENTS.md` requires.
- Before the drop, verify that every repository ID present in any of the five legacy D1 tables has a `queue_moved.copied_at` row in its `Repository` object. Query the object storage directly. The prerequisite PR's `## Validation` links the first check.
- Delete the `Queue` class and `QUEUE` binding with a `deleted_classes` migration in `packages/web/wrangler.jsonc`. Remove the queue copy marker from the repository reset's preserved tables.
- Add a D1 migration dropping the five tables, their indexes, and the `workflow_drop` trigger. Coordinate the trigger removal with the migration that drops `workflow_marks`. Use the next available migration number when the drop is ready.

Decided 2026-12-01 (maintainer, /quest-run): ✅ the deploy that shipped the prerequisite succeeded. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) ran on public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has #1093's squash commit `0cea15905b7abd6a5ca8204b20df3c520dbf5b5d` as an ancestor, and Worker version `beb49741-6525-47f4-8643-bd97586daa62` has served production since 2026-12-01 00:07:47Z. The 24-hour drain ends 2026-12-02 00:07:47Z UTC; check that time has passed before dropping.

## Scheduled

- 2026-12-02 - the 24-hour drain after the deploy that shipped #1093 ends 2026-12-02 00:07:47Z UTC
