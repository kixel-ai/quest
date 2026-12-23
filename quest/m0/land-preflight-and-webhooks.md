# [XS] Post failing jobs and units with quest-land's queue drops

## Goal

A PR `quest-land` drops for `failed_checks` or `checks_timed_out`, from its own queue or GitHub's, posts its failing jobs, their first failed steps, and their failed units as `failures` on the `dropped` event, so `queue_events` on kixel.quest shows why queue builds fail across repositories.

## Plan

Senders and the server deploy separately, so the server landed first: `parseQueue` takes `failures`, and `queue_events.failures` stores it. `Removal.jobs` already holds each job's workflow, name, step, and units.

- Pass the removal's jobs to `queueReporter` (`packages/land/src/land-events.ts`), cut to `QUEUE_FAILURE_LIMIT` and `QUEUE_NAME_LIMIT`. The own queue reports the drop in `finishDrop`. GitHub's queue reports it in `observeQueue` before `handle` reads the logs, so post the same event again, its `at` unchanged, with its failures once they are read and the first post settles: `queue_events` keeps the newest row for a key.
- Remove `failures` from `Unsent` in `packages/server/test/wire.ts` and add it to the canonical queue payload.
- Verify in ClickHouse that a failed queue build's row names its units.

## Waiting

- kixel.quest: the deployed server accepts `failures`. Check that `quest query "SELECT failures FROM queue_events LIMIT 1"` succeeds; until then it answers an unknown column.

## Related

- [Add /ingest/alerts telemetry and remediation funnel visibility on kixel.quest](/quest/m1/alert-telemetry-ingest.md) - tracks outcomes and MTTR of emitted alerts
