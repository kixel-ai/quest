# [S] Fix CgroupMonitor busy-poll, hostWorkers over-throttling, and high-RAM swap clamp

## Goal

Fix the live resource-monitoring and admission defects from [#2921](https://github.com/kixel-ai/quest/pull/2921), [#2913](https://github.com/kixel-ai/quest/pull/2913), and [#2893](https://github.com/kixel-ai/quest/pull/2893) so non-delegated Linux hosts do not busy-poll at 20 Hz, nested/non-telemetry gates do not spawn redundant pollers, sibling `quest test` runs share workers fairly, and high-RAM hosts are not falsely clamped to zero memory.

Non-goals: replacing `Line` with SQLite (owned by [#2949](https://github.com/kixel-ai/quest/pull/2949)) or re-introducing pre-[#2495](https://github.com/kixel-ai/quest/pull/2495)'s FD-5 `HOLD` process.

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit): ✅ hotfix [#2921](https://github.com/kixel-ai/quest/pull/2921), [#2913](https://github.com/kixel-ai/quest/pull/2913), and [#2893](https://github.com/kixel-ai/quest/pull/2893) immediately in a fast `m0` quest rather than reverting [#2921](https://github.com/kixel-ai/quest/pull/2921), because fixed `CgroupMonitor` telemetry compounds directly into the SQLite lease ledger's live RSS subtraction and the learned peak-memory profiler (rejected: reverting `#2921` and leaving Linux gate CPU/peak-memory telemetry dark until the lease ledger ships).

Implementation details:

1. **Fix `CgroupMonitor` busy-poll, nested-gate storm, docs tabs & tests (`packages/cli/src/sys/supervise.ts`, `ci/gate.ts`, `docs/` — [#2921](https://github.com/kixel-ai/quest/pull/2921)):**
   - Instantiate `CgroupMonitor` in `supervise()` (`packages/cli/src/sys/supervise.ts:433`) only when a callback consumes its samples (`onMetrics`, or the `onUsage` live-memory reports [#2949](https://github.com/kixel-ai/quest/pull/2949) adds for every outermost gate's lease, which must keep polling without telemetry consent), and pass `onMetrics` from `gate()` only when `!nested && (consent || waits)`, computed in `gate()` (`packages/cli/src/ci/gate.ts:624-625`) and passed into `gated()` (`gate.ts:765`), whose own local `waits` means something else, so nested `quest test` batches and non-telemetry runs do not spawn redundant `background.slice` pollers whose results are discarded.
   - Fix the 50ms infinite busy-poll (`packages/cli/src/sys/supervise.ts:235, 241-278`): check `existsSync(this.unit)` separately from `cpu.stat`/`memory.peak`, cap fast `DRAIN_MS = 50ms` discovery attempts (e.g., <= 1s), and stop polling entirely when the parent scope exists without delegated `cpu.stat`/`memory.peak` controllers (or back off cleanly to `CGROUP_POLL_MS` once discovery expires).
   - Fix leading tabs on list continuation lines in `docs/gate.md:181-184` and `docs/telemetry/session-records.md:91-93`, and update the sample JSON `"cpu": null` at `docs/telemetry/session-records.md:11`.
   - Replace the real-`systemd-run` + `sleep 1.2` test in `packages/cli/test/gate-signals.test.ts:47-71` with direct unit tests of `CgroupMonitor` against temp cgroup fixtures covering vanished sibling scopes, CPU max retention, missing controllers (verifying fast-poll termination), and non-Linux `null`.
2. **Fix `hostWorkers()` grouping and consistent `JS_WORKER_CAP` (`packages/cli/src/ci/test.ts`, `scripts/test.ts` — [#2913](https://github.com/kixel-ai/quest/pull/2913)):**
   - In `hostWorkers()` (`packages/cli/src/ci/test.ts:1710-1718`), count unique active sibling `(owner.host, owner.pid)` owners (excluding `LIGHT_MEMORY` tickets) rather than raw ticket count (after [#2949](https://github.com/kixel-ai/quest/pull/2949), the same grouping over the ledger's admitted command leases, still leaving out the enclosing gate's) so a single multi-batch sibling `quest test` process does not starve a latecomer down to 1 worker/batch, and avoid triggering synchronous `stopScope()` inside `admitted()`.
   - Apply `JS_WORKER_CAP = 24` consistently across non-workspace Bun tasks (`test-scripts`, `test-scripts-cli`) as well as `workspace = "js"` (`packages/cli/src/ci/test.ts:1491`) and align platform behavior with `scripts/test.ts:52`.
3. **Bound `linuxMemory()` high-RAM swap clamp relative to `systemd-oomd` (`packages/cli/src/ci/gate.ts:329-342`, `docs/gate.md:81-83` — [#2893](https://github.com/kixel-ai/quest/pull/2893)):**
   - Keep the clamp relative to `systemd-oomd`'s 90% memory + 90% swap kill threshold (`0.1 * total` free RAM), using `available <= Math.min(0.2 * total, 0.1 * total + 8 * GiB)` (10% of `total` plus an `8 GiB` headroom margin, capped at the existing 20% ratio on smaller hosts) so a 256 GiB host with 50 GiB free RAM and 4 GiB swap is not hard-blocked while still clamping at `<= 33.6 GiB` (well above `oomd`'s `25.6 GiB` kill threshold). Update `docs/gate.md:81-83` to document the bound. This supersedes the lease ledger plan's "keep the 20% available floor unchanged"; the ledger's solo admission rule keeps calling `linuxMemory()` and inherits the new bound.

Tests: add unit tests in `packages/cli/test/gate-signals.test.ts`, `packages/cli/test/gate.test.ts`, and `packages/cli/test/test-admission.test.ts`; verify `just check` and `just test`.

## Related

- [SQLite WAL gate lease ledger with CPU and memory reservations](https://github.com/kixel-ai/quest/pull/2949) - open PR that extends `CgroupMonitor` and replaces `Line`; this quest adapts to it if it lands first
- [Local tree-wide peak-memory profiler for quest gate](/quest/m0/gate-peak-memory-profiler.md) - learns from the same monitor
