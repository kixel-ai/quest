# [M] Trickle gate command admission under sustained CPU pressure

## Goal

CPU pressure slows how fast commands start but never blocks one that already fits the CPU budget.

On 2026-12-24, `host-runs/` telemetry showed commands using `<10` CPU-seconds waited 21 hours across 1,588 runs (p90 124 s, 14 h in one 6 h burst) even after [#2413](https://github.com/kixel-ai/quest/pull/2413), and on a workstation all 561 waits across Dec 24–25 occurred in lane `queue` (none in `quick` or `light`). Commands that fit the CPU budget and memory should drain steadily under sustained CPU PSI rather than stalling indefinitely on `load`.

Non-goals: raising or removing the 15% dual-window CPU PSI threshold (`CPU_PRESSURE = 15`), adding a wall-clock cap on pressure waits, relaxing `quest gate admit`'s strict CPU-pressure blocking for new agents, weakening CPU budget / memory availability / memory pressure / queue-ordering / backfill protections, changing command-family charge estimation (owned by [gate-short-job-memory.md](/quest/m0/gate-short-job-memory.md)), or replacing FIFO backfill policy (owned by [gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md)).

## Plan

- Maintainer (2026-12-24): ✅ Plan [M] trickle admission under CPU pressure — admit one pressure-held command per 10 s kernel PSI window, replayed against logged lanes before locking (rejected: raising the 15% dual-window threshold, capping pressure wait).

Implementation:

- **Replay against logged traces first**: before finalizing the admission logic, run a rerunnable replay against local `$XDG_STATE_HOME/quest/host-runs/` JSONL traces (`LoggedGateRun`, `packages/core/src/host-metrics.ts:196-222`, which records exact `lane`, timestamps, `waited.{load,queue,memory}`, `exit`/`cancelled`, `cpuMs`, `peakWorkingSetBytes`/`peakMemBytes`, `oomKills`/`memHighEvents`, and unwrapped `command` name — unlike `v_host_gate_runs`, which omits `lane`). Scope the replay strictly to what those logs contain:
  - Cover busy bursts and quiet windows, exact lanes (`queue`, `quick`, `light`, `priority`), actual CPU/RSS usage, failures, and commands with short or first-seen runs.
  - Because `LoggedGateRun` does not record full argv, learned CPU charges, `tier`, queue rank, or host-wide PSI `avg10`/`avg60`, infer pressure-active intervals from logged `waited.load > 0` runs and run charge sensitivity bounds (`COLD_CPU = 4` vs observed `cpuMs / duration`) rather than fabricating missing PSI or rank fields. Measure wait reduction by lane and CPU-seconds and inspect resulting concurrent observed CPU/RSS overlap; leave live host PSI and memory-pressure validation to post-merge host telemetry rather than expanding log schemas here.
- **Trickle `queue`-lane command admission in `packages/cli/src/ci/gate.ts`**:
  - Keep `CPU_PRESSURE = 15` and `cpuStarved` (`avg10 >= 15 && avg60 >= 15`, `packages/cli/src/ci/gate.ts:428-435`) and `QUICK_RUNS = 3` / `quick` / `light` (`packages/cli/src/ci/gate-runs.ts:19,167-176`) unchanged.
  - Add `CPU_TRICKLE_MS = 10_000` (using Linux PSI's 10 s `avg10` window rather than an invented cap) and update the CPU-pressure branch in `admit()` (`packages/cli/src/ci/gate.ts:1112-1117`). Under sustained CPU pressure (`cpuStarved`), a `queue`-lane caller that already passes `room()` (CPU budget), available memory / ramp / tmpfs checks, and memory pressure (`host.pressure() < PRESSURE`) is paced rather than indefinitely blocked — plainly allowing the CPU budget to fill at up to one paced command per 10 s until CPU PSI drops below 15%, the CPU budget fills, or memory / memory PSI (`>= 10%`) stops further starts:
    - **Eligibility**: only the highest-ranked waiting caller whose only remaining blocker is CPU pressure may claim the trickle slot (preserving `finish`/`start` rank order and `STARVE_MS` aging). Under current FIFO this is `ahead.length === 0` (any `quick`/`light` caller ahead skips CPU pressure and admits immediately); if [gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md) lands alongside or ahead of this quest, a backfilling `queue` caller behind a CPU/memory-blocked head qualifies when no higher-ranked caller is itself pressure-held.
    - **Window**: at least `CPU_TRICKLE_MS` (10 s) must have elapsed since the previous `queue` or `priority` admission timestamp, so a freshly started heavy build gets one 10 s window to ramp memory and show in host metrics before another pressure-held command starts, and concurrent callers cannot burst all at once.
  - Persist that pacing timestamp atomically in the versioned gate ledger published via `host.publish(...)` (bumping `LEDGER_VERSION` in `packages/cli/src/ci/gate.ts:548` from `4` to `5` when changing the ledger file shape) so:
    - Concurrent callers racing at the 10 s boundary resolve atomically via ledger CAS with strictly one winner per window and no lock.
    - A trickled command that finishes and calls `release()` in `<10 s` still leaves the pacing timestamp intact for the remainder of the 10 s window.
    - Backward clock steps (`packages/cli/src/ci/gate.ts:1066`) clamp the pacing timestamp to `now` alongside `entry.at` and `entry.seen` so a clock jump cannot stall trickle admission.
    - `quick` and `light` admissions do not advance the pacing timestamp, so a stream of `quick`/`light` runs cannot starve a pressure-held `queue` caller.
  - While waiting for the 10 s trickle window (or behind a higher-ranked caller), continue reporting `reason = "load"`, logging `waited.load`, and polling every `POLL_MS` (250 ms) without changing `host-runs` or waits log schemas.
  - Preserve all existing guards: CPU budget (`room()`), available memory / `RAMP_MS` / tmpfs caps, memory pressure (`PRESSURE = 10`), head-of-queue idle progress (`head`), `light` backfill, and `priority` bypass.
- **Keep strict CPU-pressure blocking in `quest gate admit` (`packages/cli/src/ci/admission.ts:87`)**:
  - `evaluate()` in `packages/cli/src/ci/admission.ts:87` continues to return `ready: false, reason: "load"` with no trickle whenever `cpuStarved(cpu.pressure)` is true.
  - Interaction: `quest gate admit` gates launching new long-lived agents onto a host (and feeds `--probe` fleet scheduling), whereas `quest gate <cmd>` gates individual commands for agents already running there. Keeping strict blocking in `admission.ts` preserves external-contention protection so new agents do not pile onto a CPU-starved host while sustained CPU pressure persists (including load added by trickled commands), while already-running agents keep draining commands that fit the CPU budget at 1 per 10 s.
  - Verify `gateSnapshot().backlog` (`packages/cli/src/ci/gate.ts:965`) continues to exclude a pressure-held head that fits `room()`, so `--probe` reports `reason: "load"` rather than `reason: "queue"`.
- **Docs & tests**:
  - Update `docs/gate.md` to explain 1-per-10s trickle admission for `queue`-lane commands under sustained CPU pressure (including that the CPU budget can fill at one command per 10 s while memory and memory PSI remain hard stops), contrast it explicitly with `quest gate admit`'s strict CPU-pressure blocking, and update the ledger version paths (`admissions-v5` / `agents-v5`) if `LEDGER_VERSION` bumps.
  - Add deterministic clock-injected tests in `packages/cli/test/gate.test.ts` (and verify `packages/cli/test/admission.test.ts`) covering: multiple pressure-held `queue` commands admitting strictly 1 per 10 s in rank order (`finish` before `start`) with `waited.load` recorded; a `<10 s` trickled command calling `release()` without allowing a second start inside the same 10 s window; concurrent callers racing at the 10 s boundary admitting at most one; `quick`/`light` admissions bypassing CPU pressure without resetting the 10 s trickle timer; CPU budget exhaustion, insufficient memory, and memory pressure (`>= 10%`) still blocking when the trickle window is open; backward clock step clamping the pacing timestamp; and `quest gate admit` staying strictly blocked on `load` while commands trickle.

## Closes

- [#2411](https://github.com/kixel-ai/quest/issues/2411)

## Related

- [Add bounded backfill around blocked heavy gate heads](/quest/m0/gate-bounded-backfill.md) - sibling scheduling quest editing `admit()` in `packages/cli/src/ci/gate.ts`
- [Normalize gate command families and stop short jobs from waiting on memory](/quest/m0/gate-short-job-memory.md) - sibling gate quest editing charge estimation and memory admission (lists #2411 as a non-goal)
