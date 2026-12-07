# [M] Persist per-reason gate wait durations locally and in Kixel Quest

## Goal

Record explicit per-reason wait durations (slot/queue, memory floor, priority yield) for every `quest gate` run, including runs cancelled or exited before admission, in both host-local `waits/*.jsonl` and `kixel.quest`'s `HostGateRun` ingest and ClickHouse schema, so no gate wait is logged unattributed.

Non-goals: changing gate admission policy (owned by [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md)) or backfilling historical pre-change `waits/*.jsonl` rows.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing ~190h of 238h weekly gate wait on a Linux workstation logged as `waited: { load: 0, memory: 0 }` because queue and spacing waits were omitted):

- ✅ Add full per-reason wait duration fields to both host-local `waits/*.jsonl` and `kixel.quest`'s `HostGateRun` ingest + ClickHouse schema (rejected: local `waits/*.jsonl` only without extending `HostGateRun`).

Implementation notes:

- Accumulate per-reason wait intervals continuously inside `admit()` (`packages/cli/src/gate.ts`) and flush the final in-progress interval on **both** admission and pre-admission exit/cancellation (`admitted === null`), so cancelled waits are attributed identically to admitted waits and match ClickHouse's existing `end - start` queue-wait metric.
- Extend `Waited` in `packages/cli/src/gate.ts` and `GateLine` in `packages/cli/src/waits.ts` so every millisecond between `start` and `admitted ?? end` is attributed to the slot-pool wait reasons introduced by `gate-slot-pool.md` (`slot`/`queue`, `memory`, `priority`).
- Extend `HostGateRun` and `WAIT_REASONS` in `packages/core/src/core/host-metrics.ts`, `logHostRun` in `packages/cli/src/host-runs.ts`, and the ClickHouse table/ingest/views in `packages/server` (expand-before-contract: keep older senders valid while populating the new duration columns for updated clients).
- Add unit and ingest round-trip tests in `test/gate.test.ts`, `test/wait.test.ts`, and `packages/server` verifying that the sum of attributed wait durations matches wall wait for both admitted and cancelled runs and ingests cleanly.

## Required

- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - defines the slot-pool wait reasons this telemetry persists
