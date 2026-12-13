# [S] Expand server schema for token-max incomplete pricing reasons

## Goal

Accept and store the structured incomplete-pricing reason(s) emitted by `token-max sessions` (from [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467)) in `packages/core` and `packages/server` ClickHouse `sessions` (listed under `Unsent` in `packages/server/test/wire.ts` until CLI emits them), and surface incomplete-reason counts in `packages/server/dashboards/` so operators can distinguish rate-table gaps from truncated or unreadable transcripts.

Non-goals: implementing the reason classifier inside `quest` (owned upstream by `kixel-ai/token-max`), emitting the field from `packages/cli` (split into [incomplete-pricing-reason-cli.md](/quest/m0/telemetry/incomplete-pricing-reason-cli.md) after rollout verification to satisfy `server-skew`), or backfilling historical `$0` Codex sessions (owned by [reprice-incomplete-sessions.md](/quest/m0/telemetry/reprice-incomplete-sessions.md)).

## Plan

Decided 2026-12-12 (maintainer): ✅ preserve structured pricing failure reasons upstream in `kixel-ai/token-max` and carry them expand-before-contract into `kixel.quest` ClickHouse `sessions`.

Implementation notes:

- Add the optional structured reason field(s) to `SessionRecord` in `packages/core` (defaulting to empty/null when absent so older CLI senders stay accepted) and list them under `Unsent` in `packages/server/test/wire.ts` until [incomplete-pricing-reason-cli.md](/quest/m0/telemetry/incomplete-pricing-reason-cli.md) emits them.
- Add a ClickHouse migration adding the column(s) to `sessions` and `v_sessions` in `packages/server`, and surface incomplete-reason counts in `packages/server/dashboards/`'s Spend/Data health views alongside `incomplete_count`.

Tests: wire parser, ClickHouse migration, and dashboard query tests covering every upstream `incompleteReason` variant and verifying legacy records without the field continue to ingest and pass `server-skew`.

## Waiting

- kixel-ai/token-max: [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467) ships structured `incompleteReason` on `token-max sessions` JSON and `flake.lock` pins a release containing it.

## Related

- [Reprice incomplete sessions and auto-requeue on token-max upgrade](/quest/m0/telemetry/reprice-incomplete-sessions.md) - immediate backfill and auto-reprice path
- [Verify server accepts incomplete pricing reasons before CLI emits them](/quest/m0/telemetry/incomplete-pricing-reason-rollout.md) - deploy gate before CLI emission
- [Emit token-max incomplete pricing reasons from CLI](/quest/m0/telemetry/incomplete-pricing-reason-cli.md) - CLI sender side
