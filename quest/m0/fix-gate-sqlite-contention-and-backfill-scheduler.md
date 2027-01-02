# [M] Fix quest gate SQLite contention, async-safe backfill demotion, and admissibleQueued

## Goal

Eliminate `quest gate` `"database is locked"` crashes (`#3129`) under concurrent multi-run host load (amplified by `#3130` ungating `quest test` and `#3131` raising light backfill to 16), make `#3130`'s heavy-demotion scheduler transition pure and async-safe, align `admissibleQueued()` (`#3131`) with `schedule()`, and delete leftover dead code from `#3112`.

Non-goals: re-gating `quest test` behind an outer `quest gate` wrapper or adding a persistent gate daemon.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ fix `#3129`, `#3130`, and `#3131` structurally in one cohesive gate/scheduler quest (rejected: raising `busy_timeout` alone without removing OS I/O from SQLite write locks).

- **Eliminate SQLite write-lock I/O & add `SQLITE_BUSY` resilience (`gate-database.ts`, `lease-ledger.ts`, `gate.ts`):**
  - Sample `host.memory()`, `host.pressure()`, `host.memoryPressure()`, and `alive()` liveness probes (`/proc/<pid>/stat`, cgroup files, macOS `spawnSync("/usr/bin/vm_stat")`) **outside** `LeaseLedger.#exclusive()`'s `BEGIN IMMEDIATE` transaction so SQLite write locks hold only pure in-memory SQL lasting <1ms (and avoid double-sampling `host.memory()`/`pressure()` when checking `backfills()`).
  - Add bounded jittered retry on `SQLITE_BUSY` / `SQLITE_BUSY_SNAPSHOT` in `GateDatabase.run()` (`packages/cli/src/ci/gate-database.ts:38-47`), and stop `enqueue()` (`lease-ledger.ts:294-295`) from taking `#exclusive` twice back-to-back.
  - Delta-gate `LeaseLedger.measure()` / `#beat()` (`lease-ledger.ts:365-387`) so running tasks skip redundant 5s RSS writes when RSS changed <5% and PID identity is already recorded, **while preserving lease recovery after ledger quarantine/replacement** (`lease-ledger.ts:300`) via either a cheap read verifying the lease row still exists or a slow unconditional `#restore()` heartbeat.
  - Add a concurrent multi-process contention test proving simultaneous `enqueue`/`measure`/`poll`/`release` traffic never fails with `"database is locked"`.
- **Make `#3130`'s quick-to-heavy demotion pure and async-safe (`test-scheduler.ts`, `test-batch.ts`, `test-exec.ts`):**
  - Replace the in-place synchronous `queued.backfill = false` mutation in `packages/cli/src/ci/test-batch.ts:130` with an explicit pure scheduler transition (`demote(state, batch)` in `test-scheduler.ts`) that invokes `request()` on completion—removing the landmine where any async work (like SQLite retry) before `sized()` stalls quick-task unblocking.
  - Allow a waiting heavy batch `H2` to claim its FIFO ledger slot when only a light backfill task `Q1` is waiting in `state.waiting` (`test-scheduler.ts:71-76`), and avoid oversubscribing `QUEST_WORKERS` on a 1-CPU backfilled quick JS suite when waiting builds are memory-bound (`test-workers.ts:50-65`).
  - Cover demotion across async yield boundaries and heavy-behind-light ordering in `packages/cli/test/test-scheduler.test.ts`.
- **Align `admissibleQueued()` with `schedule()` & delete dead code (`admission.ts`, `gate.ts`):**
  - Update `admissibleQueued()` (`packages/cli/src/ci/admission.ts:60-81`) to subtract priority waiters' CPUs from `remaining`, account for up to `backfillLimit` queued light tasks behind a blocked heavy head, and cap queued memory against remaining headroom so admission reflects actual `schedule()` behavior.
  - Cite the measured host constraint for `backfillLimit(cpuBudget)` (`gate.ts:59`) per `CONTEXT.md`.
  - Delete dead `export function pressured()` (`packages/cli/src/ci/gate.ts:122-127`), left unused after `#3112`.
- **Verification:**
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3129](https://github.com/kixel-ai/quest/issues/3129) - `quest gate` fails a task with "database is locked" when several runs share a host
