# [S] Expand server schema for decision dialogId and deduplicated dialog wait

## Goal

Add an optional `dialogId` field to `DecisionRecord` in `packages/core`, store it in a new ClickHouse `decisions.dialog_id` column, and update `ui_pr_lifecycle.decision_wait_ms` so batched questions sharing a `(session, dialog_id)` count wall-clock answer wait once per dialog rather than multiplying elapsed time by batch size.

Non-goals: emitting `dialogId` from `packages/cli` (split into [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) after rollout verification to satisfy `server-skew`), changing per-question row granularity in `decisions`, or backfilling `dialog_id` on historical rows.

## Plan

Decided 2026-12-12 (maintainer): ✅ add optional `dialogId` to `DecisionRecord` + ClickHouse `decisions.dialog_id` (expand before contract) so views deduplicate elapsed answer time per dialog while preserving dialog grouping (rejected: emitting `answerMs` only on the first question with no schema change; splitting `answerMs` evenly across questions in a batch).

Implementation notes:

- In `packages/core/src/core/decisions.ts`, accept an optional non-empty string `dialogId?: string | null` on `DecisionRecord` (defaulting to `null` when absent so older CLI senders stay accepted) and list `dialogId` under `Unsent` in `packages/server/test/wire.ts` until [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) begins sending it.
- Add a new ClickHouse migration adding `dialog_id Nullable(String)` to `decisions` and updating `ui_pr_lifecycle` (currently in `packages/server/migrations/0028_lifecycle_rules.sql`) so `decision_wait_ms` deduplicates rows sharing a non-null `(harness, session, dialog_id)` (taking `max(answer_ms)` once per dialog) while summing rows with `dialog_id IS NULL` as before.
- Wire `dialog_id` through `packages/server/src/rows.ts` and `packages/server/src/backfill.ts` (if still present before Worker retirement).

Tests: unit and ClickHouse migration/view tests in `packages/core` and `packages/server/test/` verifying posts with and without `dialogId` ingest cleanly, `server-skew` passes, and a 3-question batch sharing one `dialog_id` with `answer_ms = 60000` contributes `60000` (not `180000`) to `ui_pr_lifecycle.decision_wait_ms`.

## Related

- [Fix asked-decision PR attribution for coordinators](/quest/m0/telemetry/decision-pr-attribution.md) - companion attribution fix
- [Verify server accepts decision dialogId before CLI emits it](/quest/m0/telemetry/decision-dialog-id-rollout.md) - deploy gate before CLI emission
- [Emit dialogId on asked decisions from CLI](/quest/m0/telemetry/decision-dialog-id-cli.md) - CLI sender side
