# [M] Persist per-reason gate wait durations locally and in Kixel Quest

## Goal

Record explicit per-reason wait durations (budget `queue`, `memory` floor, and finish-first priority yield, the part of a `start` caller's queue wait that `finish` callers arriving after it took) for every `quest gate` run, including runs cancelled or exited before admission, in both host-local `waits/*.jsonl` and `kixel.quest`'s `HostGateRun` ingest and ClickHouse schema, so no gate wait is logged unattributed.

Non-goals: changing gate admission policy (the weighted CPU and memory budgets `admit()` in `packages/cli/src/gate.ts` implements) or backfilling historical pre-change `waits/*.jsonl` rows.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing ~190h of 238h weekly gate wait on a Linux workstation logged as `waited: { load: 0, memory: 0 }` because queue and spacing waits were omitted):

- ✅ Add full per-reason wait duration fields to both host-local `waits/*.jsonl` and `kixel.quest`'s `HostGateRun` ingest + ClickHouse schema (rejected: local `waits/*.jsonl` only without extending `HostGateRun`).

Implementation notes:

- Accumulate per-reason wait intervals continuously inside `admit()` (`packages/cli/src/gate.ts`) and flush the final in-progress interval on **both** admission and pre-admission exit/cancellation (`admitted === null`), so cancelled waits are attributed identically to admitted waits and match ClickHouse's existing `end - start` queue-wait metric.
- `Waited` in `packages/cli/src/gate.ts` already attributes each admitted wait's milliseconds to the budgets' reasons (`queue`, `memory`); extend it and `GateLine` in `packages/cli/src/waits.ts` with the priority yield, and so a cancelled wait's milliseconds between `start` and `end` are attributed too.
- Extend `HostGateRun` and `WAIT_REASONS` in `packages/core/src/core/host-metrics.ts`, `logHostRun` in `packages/cli/src/host-runs.ts`, and the ClickHouse table/ingest/views in `packages/server` (expand-before-contract: keep older senders valid while populating the new duration columns for updated clients).
- Add unit and ingest round-trip tests in `test/gate.test.ts`, `test/wait.test.ts`, and `packages/server` verifying that the sum of attributed wait durations matches wall wait for both admitted and cancelled runs and ingests cleanly.
