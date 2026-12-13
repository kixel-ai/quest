# [M] Reprice incomplete sessions and auto-requeue on token-max upgrade

## Goal

Add `quest records flush --reprice-incomplete` to re-run `token-max` over local transcripts whose previously sent session records were incomplete (such as the 6,123 historical `$0` Codex sessions) and idempotently re-post them to ClickHouse, and automatically requeue previously sent `complete: false` sessions once whenever the host's `token-max` version changes so future model-rate updates recover automatically.

Non-goals: estimating missing token counts, repricing server-side in ClickHouse from stored token counts, changing subscription multipliers, or wiring structured `incompleteReason` fields (tracked in [incomplete-pricing-reason.md](/quest/m0/telemetry/incomplete-pricing-reason.md) pending upstream [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467)).

## Plan

Decided 2026-12-12 (maintainer): ✅ add `quest records flush --reprice-incomplete` and auto-requeue previously sent `complete: false` sessions once when the local `token-max` version changes (rejected: manual `--reprice-incomplete` only without automatic version-change requeue; server-side ClickHouse repricing duplicating `token-max` pricing tables).

ClickHouse's `sessions` table is a `ReplacingMergeTree(ingested_at)` keyed by `(harness, session)`, so resending a newly priced record replaces the `$0` / `complete = false` row cleanly.

Implementation notes:

- **Ongoing local index (preserving full `Pending` context):** persist a compact local index of sent sessions whose uploaded record had `complete: false`, storing the full `Pending` record (including `reviewed`, `rules`, `untracked`, and `read`, per `packages/cli/src/send.ts:96-122`) alongside the `token-max --version` string that last priced it, pruned past the existing retention window. Retaining full `Pending` context ensures repriced reviewer and routed sessions keep their exact PR, role, and original `rulesVersion`.
- **Historical backfill seeded from ClickHouse (`quest records flush --reprice-incomplete`):** because the local index starts empty and scanning local transcripts with an upgraded `token-max` cannot distinguish previously `$0` sessions from sessions that were always complete, seed manual `--reprice-incomplete` (optionally bounded by `--since`) by querying the destination's `/api/query` for `NOT cost_complete` sessions (`harness`, `session`, `raw` stored `SessionRecord`) belonging to this host, intersected with transcripts available locally on this host. For any seeded session absent from the local index, take its stored `SessionRecord` from ClickHouse `raw` (preserving its original `repository`, `branch`, `quest`, `pulls`, `role`, `routing`, `rulesVersion`, `waits`, and `timing` verbatim) and update **only** its pricing and token fields (`models`, `cost`, `complete`, token counts) from fresh `token-max` output before re-uploading only records whose pricing changed or became complete.
- **Automatic requeue on `token-max` upgrade:** on normal `quest records flush`, compare current `token-max --version` against the recorded version on tracked local-index entries; when `token-max` has upgraded, automatically requeue those incomplete sessions once (updating their recorded `token-max` version afterward so a session that remains genuinely incomplete is not retried on every flush).
- Coordinate with [sender-dedup-token-max.md](/quest/m0/telemetry/sender-dedup-token-max.md) so repricing shares a single `token-max` invocation per destination.

Tests: unit and flush integration tests in `test/send.test.ts` verifying (1) `--reprice-incomplete` seeds from destination `NOT cost_complete` records, updates only pricing/token fields on stored `raw` records without overwriting a detached reviewer's `role`, `pulls`, or `rulesVersion`, and leaves already-complete sessions untouched; (2) the local index retains full `Pending` fields (`reviewed`, `rules`, `untracked`, `read`) across repricing; and (3) a `token-max` version bump auto-requeues tracked incomplete sessions once and stops retrying when still incomplete.

## Related

- [Expand server schema for token-max incomplete pricing reasons](/quest/m0/telemetry/incomplete-pricing-reason.md) - surfaces why pricing failed once upstream [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467) lands
- [Deduplicate token-max runs across mixed URL buckets in quest records flush](/quest/m0/telemetry/sender-dedup-token-max.md) - shared `token-max` invocation per destination
