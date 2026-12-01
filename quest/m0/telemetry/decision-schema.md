# [XS] Drop unproduced decision fields

## Goal

`DecisionRecord` drops what nothing produces: `outcome` with `DECISION_OUTCOMES`, and `disputes`, `DisputeOutcome`, `DISPUTE_RULERS`, and the `review-dispute` category, so `quest` stops sending them and the Worker refuses them on new posts, while the posts log's replay still reads the earlier posts that carry them.

Non-goals: sending unasked decisions ([unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md)); reading dispute rulings ([dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md)).

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)):

- ✅ Add `surfaced` to the decision key, expand then contract (rejected: one index sequence shared by asked and unasked decisions; keying by PR and entry).
- ✅ Drop the `reworked` outcome: no signal ties a later round to one decision's work, and a merge pick whose typed answer sends the PR back to `/quest-iterate` already counts as an override (rejected: keeping it as a quest). With a revert read at report time from the fixes naming the decision's PR under `## Caused by`, `outcome` has no producer.
- ✅ Derive dispute rulings from the `/reviews` posts, dropping the schema's dispute fields (rejected: a `review-dispute` decision per ruling).

The expand step landed in the PR that rewrote this quest: `decisionKey` and the Worker's `decision_records` key by `surfaced`, rows already held migrate in place, and the parser takes a post with or without `outcome` and `disputes`. Its deploy and `quest`'s daily release are unordered, so this contract step waits for the deploy.

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this quest as the XS contract step after the deploy (rejected: leaving the unused fields in place).

- **Contract:** the sender (`packages/cli/src/decisions.ts`) stops sending `outcome` and `disputes`; `parseDecisions` refuses them and the `review-dispute` category on new posts, as `store()` in `packages/web/src/decision-records.ts` reads them, while that file's `derive`, which replays the posts log through the same parser today, takes earlier posts carrying `outcome: null` and `disputes: []` by dropping those fields before parsing, so a rebuild never refuses an entry the log already holds. The Worker stops writing `decision_record_disputes` and drops the table and the `outcome` column, which nothing reads.

Tests: the parser refuses a new post with the dropped fields, and the replay reads one with them.

## Waiting

- kixel.quest: Check that a `POST /decisions` holding an asked and an unasked decision of one session and index answers `{"decisions": 2, ...}`. It needs a `quest login` token. The expand step ([#1088](https://github.com/kixel-ai/quest/pull/1088), `4c9ace7d`) is deployed: the [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has it as an ancestor, made Worker version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z.
