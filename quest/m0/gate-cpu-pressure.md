# [M] Trickle gate command admission under sustained CPU pressure

## Goal

CPU pressure slows how fast commands start but never blocks one that already fits the CPU budget.

On 2026-12-24, `host-runs/` telemetry showed commands using `<10` CPU-seconds waited 21 hours across 1,588 runs (p90 124 s, 14 h in one 6 h burst) even after [#2413](https://github.com/kixel-ai/quest/pull/2413), and on a workstation all 561 waits across Dec 24–25 occurred in lane `queue` (none in `quick` or `light`). Commands that fit the CPU budget and memory should drain steadily under sustained CPU PSI rather than stalling indefinitely on `load`.

Non-goals: raising or removing the 15% dual-window CPU PSI threshold (`CPU_PRESSURE = 15`), adding a wall-clock cap on pressure waits, relaxing `quest gate admit`'s strict CPU-pressure blocking for new agents, weakening CPU budget / memory availability / memory pressure / queue-ordering / backfill protections, changing command-family charge estimation (owned by [gate-short-job-memory.md](/quest/m0/gate-short-job-memory.md)), or replacing FIFO backfill policy (owned by [gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md)).

## Plan

- Maintainer (2026-12-24): ✅ Plan [M] trickle admission under CPU pressure — admit one pressure-held command per 10 s kernel PSI window, replayed against logged lanes before locking (rejected: raising the 15% dual-window threshold, capping pressure wait).

Implementation:

- **Replay against logged traces first**: before finalizing the admission logic, run a rerunnable replay against local `$XDG_STATE_HOME/quest/host-runs/` JSONL traces (`lane` is logged in local `host-runs/`, not in `v_host_gate_runs`), covering both busy bursts and quiet windows, exact lanes (`queue`, `quick`, `light`, `priority`), CPU-budget fit (`COLD_CPU = 4` vs learned charges), queue rank position, actual CPU/RSS usage, failures, and previously unseen commands (supplement with a seeded replay matching those regimes if the implementer host's local logs are sparse). Use the replay to verify wait reduction on `<10` CPU-second commands, check that trickling does not cause bursts or memory/OOM spikes under external contention, and confirm whether the 10 s window should advance on every non-`quick`/non-`light` admission (giving a freshly started heavy build a full 10 s `avg10` window before a pressure-held command trickles) or only on pressure-held admissions.
- **Trickle `queue`-lane command admission in `packages/cli/src/ci/gate.ts`**:
  - Keep `CPU_PRESSURE = 15` and `cpuStarved` (`avg10 >= 15 && avg60 >= 15`, `packages/cli/src/ci/gate.ts:428-435`) and `QUICK_RUNS = 3` / `quick` / `light` (`packages/cli/src/ci/gate-runs.ts:19,167-176`) unchanged.
  - Add `CPU_TRICKLE_MS = 10_000` (matching Linux PSI's 10 s `avg10` window) and update the CPU-pressure branch in `admit()` (`packages/cli/src/ci/gate.ts:1112-1117`) so a `queue`-lane caller that already passes `room()` (CPU budget), available memory / ramp / tmpfs checks, and memory pressure (`host.pressure() < PRESSURE`) while `cpuStarved(host.cpuPressure())` is true admits when:
    - It is the highest-ranked pressure-held caller (`ahead.length === 0`, preserving `finish`/`start` rank order and `STARVE_MS` aging; any `quick`/`light` caller ahead already skips CPU pressure and admits immediately).
    - At least `CPU_TRICKLE_MS` (10 s) has elapsed since the previous paced admission, so each start's CPU load shows in the next 10 s kernel PSI reading before another pressure-held command starts.
  - Persist the pacing timestamp atomically in the versioned gate ledger published via `host.publish(...)` (bumping `LEDGER_VERSION` in `packages/cli/src/ci/gate.ts:548` from `4` to `5` when changing the ledger file shape) so:
    - Concurrent callers racing at the 10 s boundary resolve atomically via ledger CAS with strictly one winner per window and no lock.
    - A trickled command that finishes and calls `release()` in `<10 s` still leaves the pacing timestamp intact for the remainder of the 10 s window.
    - Backward clock steps (`packages/cli/src/ci/gate.ts:1066`) clamp the pacing timestamp to `now` alongside `entry.at` and `entry.seen` so a clock jump cannot stall trickle admission.
    - `quick` and `light` admissions do not advance the pacing timestamp, so a stream of `quick`/`light` runs cannot starve a pressure-held `queue` caller.
  - While waiting for the 10 s trickle window (or behind a higher-ranked caller), continue reporting `reason = "load"`, logging `waited.load`, and polling every `POLL_MS` (250 ms) without changing `host-runs` or waits log schemas.
  - Preserve all existing guards: CPU budget (`room()`), available memory / `RAMP_MS` / tmpfs caps, memory pressure (`PRESSURE = 10`), head-of-queue idle progress (`head`), `light` backfill, and `priority` bypass.
- **Keep strict CPU-pressure blocking in `quest gate admit` (`packages/cli/src/ci/admission.ts:87`)**:
  - `evaluate()` in `packages/cli/src/ci/admission.ts:87` continues to return `ready: false, reason: "load"` with no trickle whenever `cpuStarved(cpu.pressure)` is true.
  - Interaction: `quest gate admit` gates launching new long-lived agents onto a host (and feeds `--probe` fleet scheduling), whereas `quest gate <cmd>` gates individual commands for agents already running there. Keeping strict blocking in `admission.ts` preserves external-contention protection so new agents do not pile onto a CPU-starved host while each trickled command shows in the next 10 s PSI reading, while already-running agents keep draining commands that fit the CPU budget at 1 per 10 s.
  - Verify `gateSnapshot().backlog` (`packages/cli/src/ci/gate.ts:965`) continues to exclude a pressure-held head that fits `room()`, so `--probe` reports `reason: "load"` rather than `reason: "queue"`.
- **Docs & tests**:
  - Update `docs/gate.md` to explain 1-per-10s trickle admission for `queue`-lane commands under sustained CPU pressure, contrast it explicitly with `quest gate admit`'s strict CPU-pressure blocking, and update the ledger version paths (`admissions-v5` / `agents-v5`) if `LEDGER_VERSION` bumps.
  - Add deterministic clock-injected tests in `packages/cli/test/gate.test.ts` (and verify `packages/cli/test/admission.test.ts`) covering: multiple pressure-held `queue` commands admitting strictly 1 per 10 s in rank order (`finish` before `start`) with `waited.load` recorded; a `<10 s` trickled command calling `release()` without allowing a second start inside the same 10 s window; concurrent callers racing at the 10 s boundary admitting at most one; `quick`/`light` admissions bypassing CPU pressure without resetting the 10 s trickle timer; CPU budget exhaustion, insufficient memory, and memory pressure (`>= 10%`) still blocking when the trickle window is open; backward clock step clamping the pacing timestamp; and `quest gate admit` staying strictly blocked on `load` while commands trickle.

## Closes

- [#2411](https://github.com/kixel-ai/quest/issues/2411)

## Related

- [Add bounded backfill around blocked heavy gate heads](/quest/m0/gate-bounded-backfill.md) - sibling scheduling quest editing `admit()` in `packages/cli/src/ci/gate.ts`
- [Normalize gate command families and stop short jobs from waiting on memory](/quest/m0/gate-short-job-memory.md) - sibling gate quest editing charge estimation and memory admission (lists #2411 as a non-goal)
