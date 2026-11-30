# [S] Drop the merge queue's D1 tables and the Queue object

## Goal

D1 no longer has the merge queue's tables, which moved into each repository's `Repository` DO: `queues`, `queue_entries`, `queue_candidates`, `queue_drops`, and `own_stretches`, with their indexes and the `workflow_drop` trigger.
The retired `Queue` Durable Object class is deleted, and nothing reads the queue from D1 any more, the one-time copy included.

## Plan

- The deploy that shipped the earlier change succeeded at 2026-11-27 11:59 UTC: the source repository Link it in `## Validation`; `## Scheduled` holds the quest a full day past it, in UTC as the dashboard compares dates.
- Start only after a successful `deploy` run on `main` shipped the earlier change, and link that run in `## Validation`, as `migrations/AGENTS.md` requires.
- Start no sooner than a day after that deploy, so every alarm a `Queue` object set before the deploy has fired.
- Check first that every repository with a row in D1's `queues`, `queue_drops`, or `own_stretches` has copied its queue (an uninstall cascades `queues` but leaves the other two): read `SELECT copied_at FROM queue_moved` through `fanout.index` for each, which opens an object the sweep never reached (a repository without app credentials, or one no page or webhook touched) and copies it then. Check too that no object logged a failed queue copy since the deploy.
- Delete the copy in `src/store.ts` (`queueBases`, `copyQueue`, and the `queue_moved` table's use) and its call in the `Repository` object's `#openIndex`; keep `openQueue`, so a new object still creates its tables.
- Delete the `Queue` class, `queue.retired`, and the `QUEUE` binding, with a `deleted_classes` migration in `wrangler.jsonc`.
- Delete `#openIndex`'s step that keeps an alarm set before the deploy as the index's task, since every object has opened since.
- Add a migration dropping the five tables, their indexes, and the `workflow_drop` trigger.

## Scheduled

- 2026-11-29 - a day after the deploy, so every repository's object has copied and caught up
