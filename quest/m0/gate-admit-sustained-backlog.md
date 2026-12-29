# [S] Gate admit sustained backlog and settling throttle

## Goal

Stop `quest admit` from admitting new agents onto a host that already has a sustained gate queue or is actively holding queued commands in 10-second CPU-settling mode, while preserving transient 10-second PSI spike immunity on high-core hosts and avoiding false positives during `Line.take()`→`admit()`.

Non-goals: replacing `Line` with the SQLite lease ledger, lowering the `2 * hostCpus()` slot budget, or adding `--cpus` / `--memory` flags (tracked in [SQLite WAL gate lease ledger with CPU and memory reservations](/quest/m0/gate-sqlite-lease-ledger.md)).

## Plan

Decided 2026-12-29 (maintainer, `/quest-import` of [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934)):

- ✅ Land an immediate `[S]` `quest admit` backlog and settling-dip fix on the existing `Line` queues ahead of the `[M]` SQLite WAL lease ledger rewrite, so multi-core hosts stop over-admitting during sustained backlogs immediately without racing the larger ledger change (alternatives: ship admit-fix only without the lease ledger; bolt `--cpus` onto `Line`; close `#2934`).

### Implementation

1. **Close the settling-dip hole without `take()`→`admit()` false positives (`packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/admission.ts`):**
   - In `packages/cli/src/ci/gate.ts:505-508`, `blocked()` holds queued commands one every `SETTLE_MS` (10s) when `long >= sustained` (Linux `avg60 >= 15%`, macOS `load5 >= 1.5`) and `waiting > 0 || running.some(({ admitted }) => Math.abs(now - admitted!) < SETTLE_MS)`.
   - Mirror that exact settling predicate in `capacity()` (`packages/cli/src/ci/admission.ts:64-92`): define `settlingActive = queued.length > 1 || (queued.length === 1 && runningTickets.some(({ admitted }) => Math.abs(commandNow - admitted!) < SETTLE_MS))`, and extend `sustainedSaturated(pressure, settlingActive = false)` (`packages/cli/src/ci/gate.ts:282-293`) so that when `settlingActive` is true, `long >= sustained` reports CPU saturation (`ready: false`, `reason: "load"`) even if `avg10` (or `load1`) briefly dips below the sustained level.
   - This eliminates false `busy (load)` on an idle/cooled host (`avg10 = 5, avg60 = 20`) during a lone command's 1–5ms `Line.take()`→`admit()` window (where `queued.length === 1` and no command was admitted within `SETTLE_MS`, so `blocked()` admits it immediately), while still blocking new agents whenever `blocked()` is actively holding a queue in settling mode (such as `running = 29, queued = 19, avg10 = 12, avg60 = 24`).
   - When `settlingActive` is false, keep existing `sustainedSaturated()` semantics unchanged: Linux requires `avg10 >= 15% && avg60 >= 15%` (preserving PR `#2761`'s immunity to brief `<10s` `avg10 >= 40%` bursts with `avg60 < 15%`, and letting a cooled empty queue admit), and macOS requires `load1 >= 2 || (load1 >= 1.5 && load5 >= 1.5)`.

2. **Detect sustained gate queues directly from `Ticket.number` (`packages/cli/src/ci/admission.ts`):**
   - Keep `Ticket` and `Line.take()` (`packages/cli/src/ci/gate.ts:82-94, 165-190`) unchanged (no extra fields or compatibility shims; `Line` is deleted in the follow-up ledger quest).
   - In `capacity()` (`packages/cli/src/ci/admission.ts:64-92`), compute `const commandNow = commands.now()` and treat any queued ticket (`admitted === undefined`) as a sustained waiter when `commandNow - ticket.number >= SETTLE_MS` (`10_000` ms).
   - Using signed `commandNow - ticket.number >= SETTLE_MS` (never `Math.abs`) ensures:
     - Idle `Line.take()`→`admit()` windows (~1–5ms at `gate.ts:540-547`) and same-millisecond bursts (`number = last + 1 > now`, as in `gated(6, 5)` at `packages/cli/test/admission.test.ts:138`) never falsely trip `backlog`.
     - Brief `<10s` `avg10 >= 40%` spikes with `avg60 < 15%` (PR `#2761`) still admit even if a command briefly queues for `<10s`.
   - Set `cpu.backlog = runningCpu + queuedCpu + pendingCpu >= budget || sustainedQueue` in `capacity()`. Keep `hostProbeOutput` (`packages/cli/src/ci/probe.ts:13-41`) wire-compatible with zero schema changes.
   - Keep `commands.tickets()` (`gate.ts:134-160`) reaping dead owners (`alive(ticket.owner)` and `age < 3 * REFRESH_MS` when `owner.start === undefined`) and stale half-written tickets (`age < WRITE_MS = 10_000`) before `capacity()` evaluates `queued`, `settlingActive`, and `sustainedQueue`, so crashed waiters can never wedge `backlog` or `load`.

3. **Clean up stale fleet comment and docs (`packages/cli/src/pr/fleet.ts`, `docs/gate.md`):**
   - Update the stale comment at `packages/cli/src/pr/fleet.ts:250` (`// The probe's own ready leaves pending agents out of the CPUs.`, outdated since PR `#2885` added decaying `pendingCpu` to `cpu.backlog`) to explain the actual invariant: `committed(probe) < probe.cpu.budget` enforces full `pending * COMMAND_CPUS` accounting (unlike `probe.ready`'s decaying share) and caps simulated `pending + 1` placements inside `rankFleet()`.
   - Update `docs/gate.md:191-205` to document that `cpu.backlog` is also true once any queued command has waited at least `10` seconds (`SETTLE_MS`), and that `reason: "load"` also applies while the gate is actively throttling queued commands in 10-second settling mode (`avg60 >= 15%` on Linux or `load5 >= 1.5` on macOS).

### Verification

- Update and expand `packages/cli/test/admission.test.ts` (preserving `gated(6, 5)` at line 138 for fresh `< SETTLE_MS` queued tickets, and asserting that advancing the clock by `SETTLE_MS` flips `backlog: true, reason: "queue"`):
  - Live Snapshot 1/2 regression (`host.slots = 64` / `budget = 256`, `running = 29`, `queued = 19`): queued tickets `< SETTLE_MS` with no pressure keep `backlog: false` (covering `Line.take()`→`admit()`), while queued tickets `>= SETTLE_MS` report `cpu.backlog: true, ready: false, reason: "queue"` even with `runningCpu + queuedCpu = 192 < 256`.
  - Settling-dip regression: `{ avg10: 12, avg60: 24 }` (Linux) and `{ load1: 1.2, load5: 1.6 }` (macOS) report `ready: false, reason: "load"` when `queued >= 2` or when `queued === 1` with a running command admitted within `SETTLE_MS`; a lone freshly taken ticket (`queued === 1`, no recent admission) and an empty queue (`queued === 0`) under `{ avg10: 5, avg60: 20 }` both report `ready: true, reason: null`.
  - Transient `<10s` spike preservation: `{ avg10: 55, avg60: 8.5 }` with `queued === 0` and with a fresh `< SETTLE_MS` queued ticket both report `ready: true, reason: null`.
  - Same-ms burst (`ticket.number > commandNow`) and backward clock step do not false-trigger `backlog`.
  - Dead-owner and stale half-written queued tickets are reaped by `commands.tickets()` and never wedge `cpu.backlog` or `load`.
- Add regression tests in `packages/cli/test/next-fleet.test.ts` (around lines 295–320) verifying `rankFleet()` routes away from a host whose probe reports `ready: false` (`reason: "queue"` with `backlog: true`, or `reason: "load"`) even when `committed(probe) < probe.cpu.budget`.
- Run `just check` and `just test`.

## Related

- [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934) - live 128-vCPU host over-admission snapshots and CPU saturation report
