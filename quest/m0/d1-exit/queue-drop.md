# [S] Drop the merge queue's D1 tables and the Queue object

## Goal

D1 no longer has the merge queue's tables, which moved into each repository's `Repository` DO: `queues`, `queue_entries`, `queue_candidates`, `queue_drops`, and `own_stretches`, with their indexes and the `workflow_drop` trigger.
The retired `Queue` Durable Object class and its binding are deleted.

## Plan

- [The prerequisite PR](https://github.com/kixel-ai/quest/pull/1093) removes the D1 queue copy and the calls to the legacy `Queue` object. Its validation records that all 14 repositories with legacy queue rows had already copied them.
- In the drop PR's `## Validation`, link the successful deploy on `main` that shipped the prerequisite, as `packages/web/migrations/AGENTS.md` requires.
- Delete the `Queue` class and `QUEUE` binding with a `deleted_classes` migration in `packages/web/wrangler.jsonc`. Remove the queue copy marker from the repository reset's preserved tables.
- Add a D1 migration dropping the five tables, their indexes, and the `workflow_drop` trigger. Coordinate the trigger removal with the migration that drops `workflow_marks`. Use the next available migration number when the drop is ready.

## Waiting

- kixel-ai/quest: Verify that a successful `deploy` run on `main` shipped the prerequisite and that at least 24 hours have passed since it completed, allowing older Worker versions and legacy queue alarms to drain.
