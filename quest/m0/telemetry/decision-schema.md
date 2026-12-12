# [XS] Drop unproduced decision fields

## Goal

`DecisionRecord` drops what nothing produces: `outcome` with `DECISION_OUTCOMES`, and `disputes`, `DisputeOutcome`, `DISPUTE_RULERS`, and the `review-dispute` category, so `POST /ingest/decisions` refuses them on new posts, while the legacy Worker replay and the one-time R2 backfill still read historical posts carrying them.

Non-goals: reading dispute rulings ([dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md)).

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)):

- ✅ Add `surfaced` to the decision key, expand then contract (rejected: one index sequence shared by asked and unasked decisions; keying by PR and entry).
- ✅ Drop the `reworked` outcome: no signal ties a later round to one decision's work, and a merge pick whose typed answer sends the PR back to `/quest-iterate` already counts as an override (rejected: keeping it as a quest). With a revert read at report time from the fixes naming the decision's PR under `## Caused by`, `outcome` has no producer.
- ✅ Derive dispute rulings from the `/reviews` posts, dropping the schema's dispute fields (rejected: a `review-dispute` decision per ruling).

Decided 2026-12-08 (maintainer, [#1319](https://github.com/kixel-ai/quest/pull/1319#issuecomment-7538009818)): ✅ split expand/contract (rejected: accepting 400s from un-upgraded hosts; a permanent strip of legacy empties). The expand steps landed: `#1088` keys decisions by `surfaced` and parses posts with or without `outcome` and `disputes`; `#1319` stops `quest` sending them and the server writing `decisions.disputes`. Production keys asked and unasked decisions of one session and index apart (checked 2026-12-08 on #1319). This quest is the contract step:

- Make `parseDecisions` strict, dropping the fields, types, and category above, so ingest answers 400 to a post carrying any of them; remove `decisions: "outcome" | "disputes"` from `Unsent` AND remove `decisions` entries (`decisions.outcome=...`, `decisions.disputes.*`, `decisions.category=review-dispute`) from `Unemitted` in `packages/server/test/wire.ts`, and remove the dead `if (d.disputes?.length)` branch in `packages/server/src/rows.ts:320`.
- If `packages/web` is still present when this runs (before [retire-cf-worker](/quest/m0/visibility/retire-cf-worker.md) deletes it), keep the legacy Worker reading historical posts through a thin decoder in `packages/web` that strips and validates the legacy fields over the strict parser (skip if `packages/web` is already retired).
- Keep the R2 backfill (`packages/server/src/backfill.ts`) stripping historical `outcome: null` and `disputes: []`, refusing non-empty ones directly in the backfill decoder once `rows.ts:320` is removed.
- Drop the ClickHouse `decisions.disputes` column with a new migration under the next free number (applied migrations never change).

Tests: ingest refuses `outcome`, `disputes`, and `review-dispute` with 400; the legacy Worker replay and R2 backfill still read historical posts carrying the empty fields; non-empty ones stay refused.

## Waiting

- Hosts upgraded: kixel.quest serves a `packages/server` containing [#1319](https://github.com/kixel-ai/quest/pull/1319) (check the deployed commit), and every host that runs `quest` agents runs a release containing it in its sender (on each, check `quest --version` under every account whose hooks or timer run `quest records flush`, remove any resident sender an older release's `quest records install` left, as [README's Session records](/README.md#session-records) says, and run `quest records flush` there once to confirm it sends; the query alone can't clear this, since a session's `rules_version` keeps its first sender's version, so a quiet host on an old release can hide behind newer rows). As corroboration, `quest query "SELECT rules_version, count() AS n, max(at) AS last FROM decisions WHERE at > now() - INTERVAL 14 DAY GROUP BY rules_version ORDER BY last DESC"` should show no recent rows under an older release.
