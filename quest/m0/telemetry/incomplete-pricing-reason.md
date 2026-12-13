# [S] Preserve structured incomplete-pricing reasons from token-max

## Goal

Ingest and store the structured incomplete-pricing reason(s) emitted by `token-max sessions` (from [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467)) through `packages/core`, `packages/server` ClickHouse `sessions`, and `packages/cli`, so operators can tell whether an incomplete session failed due to an unknown model rate, missing token fields, skipped lines, or an unfinished file.

Non-goals: implementing the reason classifier inside `quest` (owned upstream by `kixel-ai/token-max`) or backfilling historical `$0` Codex sessions (owned by [reprice-incomplete-sessions.md](/quest/m0/telemetry/reprice-incomplete-sessions.md)).

## Plan

Decided 2026-12-12 (maintainer): ✅ preserve structured pricing failure reasons upstream in `kixel-ai/token-max` and carry them expand-before-contract into `kixel.quest` ClickHouse `sessions`.

Implementation notes:

- Follow expand-before-contract (`server-skew`): add the optional structured reason field(s) to `SessionRecord` in `packages/core` and a nullable/array ClickHouse column on `sessions` + `v_sessions` in `packages/server` first (listed under `Unsent` in `packages/server/test/wire.ts` until the server deploys), then emit them from `packages/cli/src/usage.ts` (or extracted `sessions.ts`) and `packages/cli/src/send.ts`.
- Surface incomplete-reason counts in `packages/server/dashboards/`'s Spend/Data health views alongside `incomplete_count` so rate-table gaps stand out immediately from truncated transcripts.

Tests: wire parser, ClickHouse migration, and `token-max` parser round-trip tests covering every upstream `incompleteReason` variant and verifying legacy records without the field continue to ingest.

## Waiting

- kixel-ai/token-max: [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467) ships structured `incompleteReason` on `token-max sessions` JSON and `flake.lock` pins a release containing it.

## Related

- [Reprice incomplete sessions and auto-requeue on token-max upgrade](/quest/m0/telemetry/reprice-incomplete-sessions.md) - immediate backfill and auto-reprice path
