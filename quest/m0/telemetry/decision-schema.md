# [XS] Verify decision keys in production

## Goal

Production `POST /ingest/decisions` stores an asked and an unasked decision of one session and index separately, with `quest` sending no `outcome`, `disputes`, or `review-dispute` and the endpoint refusing them. The strict format, the R2 backfill's refusal of legacy values, and `0011_drop_decision_disputes.sql` have landed; only the check against production remains.

Non-goals: sending unasked decisions ([unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md)); reading dispute rulings ([dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md)).

## Waiting

- ClickHouse ingest rollout: once kixel.quest serves `/ingest/*` from ClickHouse (it is still the legacy Worker and answers 403), post an asked and an unasked decision of one session and index to `POST /ingest/decisions` with `QUEST_INGEST_TOKEN` and check that both rows are stored apart, then delete this quest. See [push-first ingest](https://github.com/kixel-ai/quest/pull/1258).
