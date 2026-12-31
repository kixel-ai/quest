# [M] Fix gate/admission memory races, LeaseLedger bugs, and supervise.ts hangs

## Goal

Fix the verified OOM over-admission, process-supervision deadlock, SQLite lease-ledger corruption/freeze, and local cache/lock race bugs across `packages/cli/src/ci/{admission,gate,lease-ledger,cache-push,cache-serve}.ts` and `packages/cli/src/sys/{supervise,disk-cache,state-io}.ts`, and replace the simplified in-memory `gate-simulation.test.ts` harness with a joint `gate` + `admission` + real `LeaseLedger` + `MemoryProfile` model checker.

Non-goals: short-blip fallback spillover, learned CPU peaks, or decoupling read-only review placement from x86 build hosts (tracked in `#3011`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ fix all verified admission, gate, ledger, supervision, and lock-race bugs and upgrade `gate-simulation.test.ts` to model real `LeaseLedger` + `admission` + PSI + nested inheritance behavior (rejected: leaving `admission.ts` blind to committed command memory or keeping `gate-simulation.test.ts` disconnected from real `LeaseLedger`).

- **Admission & gate scheduling (`packages/cli/src/ci/admission.ts`, `packages/cli/src/ci/gate.ts`):**
  - In `admission.ts:53-86` (`capacity`), subtract running commands' residual predicted memory (`sum(running, residual)`) and queued commands' predicted memory (`sum(queued, memoryOf)`) from `headroom`, matching `gate.ts:340-343` so agents are never over-admitted onto a host whose RAM is already committed to warming-up builds.
  - Keep nested gates running immediately per `docs/gate.md:26-32` (`gate-line.test.ts:225`) so a child can never deadlock its waiting parent, while ensuring `admission.ts` and `schedule()` accurately account for the raised parent reservation while the nested child runs.
  - In `gate.ts:385` (`backfills`), pass `waiting` (`ahead.length > 0`) into `settling()` so light commands preserve strict FIFO order during post-saturation settling.
- **`LeaseLedger` concurrency, crash, and cross-platform fixes (`packages/cli/src/ci/lease-ledger.ts`):**
  - Make `seq` strictly monotonic via a persisted counter (without a `UNIQUE` constraint that causes `INSERT OR IGNORE` / `INSERT OR REPLACE` to drop held leases or overwrite sibling rows on ledger replacement), have `#restore()` (`lease-ledger.ts:354-386`) allocate a fresh `seq` on collision, and update `#write()` to upsert on `id` (`ON CONFLICT(id) DO UPDATE`) so duplicate `seq` numbers can never break `each.seq < own.seq` FIFO ordering.
  - Guard `#reap()`'s post-commit `DELETE` (`lease-ledger.ts:253-273,425-452`) so an error after `enqueue()` commits cannot leak an unreapable lease row for the process lifetime, and move `stopScope()` off the synchronous hot path (preventing 10s+ `Atomics.wait` event-loop freezes per dead scope across unrelated callers).
  - Add `Math.abs` to the non-Linux dead-lease check (`lease-ledger.ts:399`) so backward NTP clock steps cannot freeze dead leases, and key the ledger filename/owner check on a stable host identity rather than dynamic mDNS/DHCP `hostname()` (`lease-ledger.ts:206-210`).
- **Process supervision & cgroup monitoring (`packages/cli/src/sys/supervise.ts`):**
  - Fix the permanent `await read()` deadlock (`supervise.ts:472-477,560-575`) when a `setsid()` descendant inherits stdout/stderr without a systemd scope: bound pipe-close drain after process exit/reap and destroy lingering pipe handles so `quest test` never hangs indefinitely on macOS or systemd-less Linux CI runners.
  - In `scopeUnit()` (`supervise.ts:207-211`), verify `backgroundSlice` / systemd bus writability even when `QUEST_GATE_SCOPE` is inherited (avoiding hard crashes and masked `ENOENT` inside containers/bwrap sandboxes).
  - Fix macOS graceful `SIGTERM`/`SIGINT` delivery to child process groups (`supervise.ts:103,545,555` / `interrupt.ts:139`) and fix `CgroupMonitor` (`supervise.ts:321-355`) so short (<1s) nested scopes cannot pollute parent `MemoryProfile` peaks and simultaneous RSS is tracked rather than summing non-simultaneous lifetime `memory.peak`s.
- **Local cache & lock reliability (`packages/cli/src/sys/{disk-cache,state-io}.ts`, `packages/cli/src/ci/{cache-push,cache-serve}.ts`):**
  - Move `rmSync(legacyAside)` inside `initLocked` (`disk-cache.ts:232`) and check `dev:ino` on Linux so unlinked `tasks.sqlite` files reopen cleanly (matching `GateDatabase`).
  - Add TTL/heartbeat reclamation to non-Linux directory locks (`state-io.ts:226-235`) to prevent PID-reuse wedges, and guard `unlock()` against `ENOENT` (`state-io.ts:252-259`) so cleanup never masks the real error.
  - Wait for all in-flight `dump()` workers via `Promise.allSettled` + `AbortSignal` before `rmSync(work)` in `cache-push.ts:230-248,518-534`; track full `put()` continuations (`renameSync` + `remember`) in `cache-serve.ts:153-177` and retry Windows `EPERM`/`EACCES`/`EBUSY` on `renameSync`.
- **Proof & verification:**
  - Upgrade `packages/cli/test/gate-simulation.test.ts` with a `fast-check` model checker driving `gate` + `admission` + real `LeaseLedger` + `MemoryProfile` across interleaved `enqueue`/`poll`/`claimAgent`/`measure`/SIGKILL/clock-step/PSI-burst/nested-inheritance events.
  - Add regression tests for `setsid()` descendant pipe EOF without systemd, macOS child-group `SIGTERM`, multi-process `LeaseLedger` crash/`SQLITE_BUSY` recovery, and `disk-cache.ts` `legacyAside` + Linux unlink recovery.
  - Run `just gate`.

## Related

- [admit/next spillover, CPU peaks, and review-host placement](https://github.com/kixel-ai/quest/issues/3011) - complementary placement and CPU-peak work in `admission.ts`/`fleet.ts`
