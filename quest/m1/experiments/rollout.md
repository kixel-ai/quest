# [XS] Verify server accepts multi-experiment session telemetry before CLI emits it

## Goal

Confirm the live visibility server and ClickHouse are deployed with `routing.experiments` ingest and the `sessions.experiments` migration from [registry-and-ingest.md](/quest/m1/experiments/registry-and-ingest.md) before [cli-and-claude-pilots.md](/quest/m1/experiments/cli-and-claude-pilots.md) begins emitting `routing.experiments` from `packages/cli`.

## Plan

Enforces `server-skew` expand-before-contract deploy order. Once the migration is applied and live ingest accepts `routing.experiments`, delete this quest so [cli-and-claude-pilots.md](/quest/m1/experiments/cli-and-claude-pilots.md) unblocks.

## Required

- [Shared declarative experiment registry and multi-experiment ingest](/quest/m1/experiments/registry-and-ingest.md) - lands the server schema and migration

## Waiting

- Host configuration: apply the `sessions.experiments` ClickHouse migration and deploy `packages/server` (and `packages/web` if still accepting `/records`). Verify via `quest query "DESCRIBE TABLE sessions"` that `experiments` (`Map(LowCardinality(String), LowCardinality(String))`) exists on `sessions`.
