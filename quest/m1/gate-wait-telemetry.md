# [M] Persist per-reason gate wait durations locally and in Kixel Quest

## Goal

Record explicit per-reason wait durations for the existing `WAIT_REASONS` (`load`, `memory`, `queue`) for every `quest gate` run, including runs cancelled or exited before admission, in both host-local `waits/*.jsonl` and the `HostGateRun.waited` upload to `kixel.quest` (whose ingest and ClickHouse columns https://github.com/kixel-ai/quest/pull/1838 shipped), so no gate wait is logged unattributed.

Non-goals: changing gate admission policy (owned by [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md)) or backfilling historical pre-change `waits/*.jsonl` rows.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing ~190h of 238h weekly gate wait on a Linux workstation logged as `waited: { load: 0, memory: 0 }` because queue and spacing waits were omitted):

- ✅ Add full per-reason wait duration fields to both host-local `waits/*.jsonl` and `kixel.quest`'s `HostGateRun` ingest + ClickHouse schema (rejected: local `waits/*.jsonl` only without extending `HostGateRun`).

Implementation notes:

- Accumulate per-reason wait intervals continuously inside `admit()` (`packages/cli/src/gate.ts`) and flush the final in-progress interval on **both** admission and pre-admission exit/cancellation (`admitted === null`), so cancelled waits are attributed identically to admitted waits and match ClickHouse's existing `end - start` queue-wait metric.
- Extend `Waited` in `packages/cli/src/gate.ts` and `GateLine` in `packages/cli/src/waits.ts` so every millisecond between `start` and `admitted ?? end` is attributed to one of the existing `WAIT_REASONS`; gate-slot-pool reports its waits as `queue` and `memory`, and no `priority` reason exists (decided 2026-12-11 in https://github.com/kixel-ai/quest/pull/1838).
- Extend `logHostRun` in `packages/cli/src/host-runs.ts` to emit the optional `waited: { load, memory, queue }` object (whole milliseconds) that https://github.com/kixel-ai/quest/pull/1838 added to `HostGateRun`, and remove `waited` from `Unsent` in `packages/server/test/wire.ts`.
- Aggregate the split by reason in the `ui_host_waits` dashboard view (a new migration), keeping `wait_reason` and `wait_ms` for rows without one.
- Add unit and ingest round-trip tests in `test/gate.test.ts`, `test/wait.test.ts`, and `packages/server` verifying that the sum of attributed wait durations matches wall wait for both admitted and cancelled runs and passes `server-skew`.

## Required

- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - rewrites `admit()`, where these durations accumulate
- [Verify server accepts per-reason gate wait telemetry before CLI emits it](/quest/m1/gate-wait-telemetry-rollout.md) - ensures the deployed server accepts the new `HostGateRun` duration fields before CLI emission (`server-skew`)
