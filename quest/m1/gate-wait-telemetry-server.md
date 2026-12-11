# [S] Accept per-reason gate wait durations in HostGateRun server ingest

## Goal

Expand `packages/core/src/core/host-metrics.ts` (`HostGateRun` and `WAIT_REASONS`) and `packages/server` (ClickHouse migration, ingest, and views) to accept explicit per-reason gate wait durations (`queue`, `memory`, `priority`) while keeping older senders valid, registering the new optional fields under `Unsent` and new enum values under `Unemitted` in `packages/server/test/wire.ts` so `server-skew` passes.

Non-goals: emitting the new wait reasons or durations from `packages/cli` (ships in [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) after production rollout).

## Plan

Split 2026-12-10 from [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) so schema/enum expansion lands and deploys on `packages/server` ahead of the CLI sender (`scripts/check-skew.ts` rejects any PR emitting new `HostGateRun` fields or `WAIT_REASONS` values before the deployed server accepts them).

- Extend `HostGateRun` and `WAIT_REASONS` in `packages/core/src/core/host-metrics.ts` with optional per-reason duration fields and the new wait reasons defined by [gate-slot-pool.md](/quest/m1/gate-slot-pool.md).
- Add the next ClickHouse migration and update `packages/server` ingest/views to store and expose per-reason durations while preserving backward compatibility for older senders.
- Add the new optional fields to `Unsent` and new enum values to `Unemitted` in `packages/server/test/wire.ts`.
- Tests: unit, ClickHouse ingest, and `server-skew` tests in `packages/server/test/`.

## Required

- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - defines the final wait reasons (`queue`, `memory`, `priority`)
