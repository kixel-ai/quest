# [S] Decision schema for unasked choices

## Goal

`DecisionRecord`'s key gains `surfaced`, so a session's unasked decisions number 1, 2, ... apart from its asked ones without replacing them, and the schema drops what nothing produces: `outcome` with `DECISION_OUTCOMES`, and `disputes`, `DisputeOutcome`, `DISPUTE_RULERS`, and the `review-dispute` category.
Both `decisionKey` in `quest/core` and the Worker's `/decisions` rows in `packages/web` change, expand before contract, so no deployed Worker and released `quest` disagree on what a post holds or which row it replaces.

Non-goals: sending unasked decisions ([unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md)); reading dispute rulings ([dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md)).

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)):

- ✅ Add `surfaced` to the decision key, landing expand-then-contract here once the Worker folds into this repository as `packages/web` (rejected: one index sequence shared by asked and unasked decisions; keying by PR and entry).
- ✅ Drop the `reworked` outcome: no signal ties a later round to one decision's work, and a merge pick whose typed answer sends the PR back to `/quest-iterate` already counts as an override (rejected: keeping it as a quest). With a revert read at report time from the fixes naming the decision's PR under `## Caused by`, `outcome` has no producer.
- ✅ Derive dispute rulings from the `/reviews` posts, dropping the schema's dispute fields (rejected: a `review-dispute` decision per ruling).

Agent's choices:

- **Expand:** the Worker keys its decision rows by repository, harness, session, `surfaced`, and index, a migration adding `surfaced` to the key of rows it already holds, all asked. Its parser accepts a post with or without `outcome` and `disputes`, and with a `review-dispute` category. The sender changes nothing yet, so this step deploys alone.
- **Contract:** once that Worker is deployed, the sender stops sending the dropped fields, and the parser refuses them on new posts. The raw log's replay still reads the earlier posts, so it alone keeps reading `outcome: null` and `disputes: []`, as `ReviewRun`'s optional fields do for older runs.
- If the merge queue deploys the Worker before it releases `quest`, both steps land in this one PR; otherwise the contract step follows once the deploy is confirmed.

Tests: the Worker keeps an asked and an unasked decision of one session and index as two rows; a resend replaces only its own; the parser takes a post without the dropped fields, and the replay reads one with them.

## Waiting

- kixel-ai/quest: [kixel-ai/quest#1057](https://github.com/kixel-ai/quest/pull/1057) lands, folding the Worker into this repository as `packages/web`. Check that `packages/web/src/decision-records.ts` exists on `main`.

## Related

- [Unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md) - sends the unasked decisions this key makes room for
