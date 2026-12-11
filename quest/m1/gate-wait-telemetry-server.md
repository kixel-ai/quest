# [S] Accept per-reason gate wait durations in HostGateRun server ingest

## Goal

Expand `HostGateRun` in `packages/core/src/core/host-metrics.ts` and `packages/server` (ClickHouse migration, ingest, and views) to accept explicit per-reason gate wait durations for the existing `WAIT_REASONS` (`load`, `memory`, `queue`) while keeping older senders valid, registering the new optional fields under `Unsent` in `packages/server/test/wire.ts` so `server-skew` passes.

Non-goals: emitting the durations from `packages/cli` (ships in [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) after production rollout) or adding wait reasons.

## Plan

Split 2026-12-10 from [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) so the schema expansion lands and deploys on `packages/server` ahead of the CLI sender (`scripts/check-skew.ts` rejects any PR emitting new `HostGateRun` fields before the deployed server accepts them).

Decided 2026-12-11 (maintainer, /quest-run): ✅ start now, independent of [gate-slot-pool.md](/quest/m1/gate-slot-pool.md) (rejected: wait for it to land). Its open PR (https://github.com/kixel-ai/quest/pull/1604) keeps `HostGateRun.waitReason` within the existing `WAIT_REASONS` (queue waits report `queue`; `load` stops being produced), and its `QUEST_GATE_PRIORITY=1` callers skip the queue, so no `priority` reason is added. The finish-first priority yield that #1604's edit of [gate-wait-telemetry.md](/quest/m1/gate-wait-telemetry.md) asks the CLI to record is part of `queue` wait and would need its own server field beyond this quest.

- Extend `HostGateRun` with optional per-reason wait duration fields for `load`, `memory`, and `queue`, so both today's gate and gate-slot-pool's budgets gate can fill them.
- Add the next ClickHouse migration and update `packages/server` ingest/views to store and expose per-reason durations while preserving backward compatibility for older senders.
- Add the new optional fields to `Unsent` in `packages/server/test/wire.ts`.
- Tests: unit, ClickHouse ingest, and `server-skew` tests in `packages/server/test/`.

## Related

- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - its budgets gate reports `queue` and `memory` waits through these fields
