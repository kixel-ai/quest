# [XS] Drop unproduced decision fields

## Goal

`DecisionRecord` drops what nothing produces: `outcome` with `DECISION_OUTCOMES`, and `disputes`, `DisputeOutcome`, `DISPUTE_RULERS`, and the `review-dispute` category, so `quest` stops sending them and `parseDecisions` / `POST /ingest/decisions` refuse them on new posts, while the one-time R2 backfill strips those legacy fields from earlier posts before parsing.

Non-goals: sending unasked decisions ([unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md)); reading dispute rulings ([dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md)).

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)):

- ✅ Add `surfaced` to the decision key, expand then contract (rejected: one index sequence shared by asked and unasked decisions; keying by PR and entry).
- ✅ Drop the `reworked` outcome: no signal ties a later round to one decision's work, and a merge pick whose typed answer sends the PR back to `/quest-iterate` already counts as an override (rejected: keeping it as a quest). With a revert read at report time from the fixes naming the decision's PR under `## Caused by`, `outcome` has no producer.
- ✅ Derive dispute rulings from the `/reviews` posts, dropping the schema's dispute fields (rejected: a `review-dispute` decision per ruling).

The expand step landed in `#1088`: `decisionKey` keys by `surfaced` and the parser takes a post with or without `outcome` and `disputes`. Amended 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): drop the retired D1 table/column migration in `packages/web/src/decision-records.ts` (ClickHouse `decisions` never creates `outcome` or `decision_record_disputes`, and [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) removes D1).

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this quest as the XS contract step (rejected: leaving the unused fields in place).

- **Contract:** the sender (`packages/cli/src/decisions.ts`) stops sending `outcome` and `disputes`; `parseDecisions` in `packages/core` refuses them and the `review-dispute` category on new posts (`POST /ingest/decisions`), while [R2 backfill](/quest/m0/visibility/r2-backfill.md) strips legacy `outcome: null` and `disputes: []` fields from historical R2 posts before parsing.

Tests: `parseDecisions` refuses a new post with the dropped fields, and the R2 backfill normalizer reads historical posts carrying them.

## Waiting

- ClickHouse ingest rollout: verify against `POST /ingest/decisions` (with `QUEST_INGEST_TOKEN`) in [push-first ingest](https://github.com/kixel-ai/quest/pull/1258) that an asked and an unasked decision of one session and index are stored separately without collision.
- Maintainer: Where should the new decision-field restriction apply while the Worker still replays old records? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Validate at new ingest and retain legacy replay decoding (Recommended) - a historical Worker post still replays while new requests reject obsolete fields.
  - Wait for Worker retirement before tightening the shared parser - avoids separate validation paths but delays the contract.
