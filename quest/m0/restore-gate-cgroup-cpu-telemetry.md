# [S] Restore Linux per-gate cgroup CPU and peak memory telemetry

## Goal

Restore per-gate `cpu_ms` (`cpuMs`) and `peak_memory_bytes` (`peakMemBytes`) telemetry on Linux by polling systemd scope cgroup v2 `cpu.stat` (`usage_usec`) and `memory.peak` across the gate's parent scope and any nested sibling scopes during `supervise()`, populating `HostGateRun` (`v_host_gate_runs` / `ui_host_commands` / `system-fleet.ts`) and `logWait`'s `cpu` field while keeping non-Linux platforms `null`.

Non-goals: ClickHouse or `packages/core/src/host-metrics.ts` schema migrations, adding macOS `ru_maxrss` or Windows Job Object accounting here, or implementing the SQLite lease ledger and `memory_profiles` profiler from `docs/spikes/gate-lease-and-memory-profiler.md`.

## Plan

Decided 2026-12-28 (maintainer, `/quest-import` for [#2908](https://github.com/kixel-ai/quest/issues/2908)): ✅ restore Linux per-gate `cpu_ms` and `peak_memory_bytes` telemetry now rather than deferring to the follow-up quests from `docs/spikes/gate-lease-and-memory-profiler.md` or deleting the blank `system-fleet.ts` panel (rejected: leaving the `system-fleet.ts` CPU/memory panel blank until the lease-ledger rollout; deleting the panel).

Verified current state:

- Since PR [#2495](https://github.com/kixel-ai/quest/pull/2495) (`846b5a5fad`) removed `gate-runs.ts`, `packages/cli/src/ci/gate.ts` (lines 654, 668) passes `cpu: null` to `logWait` and logs `...UNMEASURED` (setting all 15 `commandMetrics` fields in `packages/core/src/host-metrics.ts:160-185` to `null`).
- The ingest and dashboard pipeline already accepts and displays both fields with no schema migrations required: `packages/server/src/endpoints/host-metrics.ts:158-184` maps `r.cpuMs` -> `cpu_ms` and `r.peakMemBytes` -> `peak_memory_bytes`, `packages/server/migrations/views/hosts.sql:70-103` exposes them in `v_host_gate_runs` and `ui_host_commands`, and `packages/server/dashboards/pages/system-fleet.ts:23-25` queries them for the `cpu` panel.

Implementation details:

- **`packages/cli/src/sys/supervise.ts` (lines 169-227, 270-360):**
  - Because `supervise()` launches systemd scopes with `systemd-run --user --scope --quiet --collect`, systemd removes the cgroup scope directory immediately on normal exit before a post-exit read can observe it.
  - Following the scope-polling design in `docs/spikes/gate-lease-and-memory-profiler.md` (Section 2.3 & Section 4), when `unit` is set on Linux, poll cgroup v2 `cpu.stat` (`usage_usec`) and `memory.peak` on a `1000ms` heartbeat during `supervise()` (plus an initial read once the scope appears and one final best-effort read on exit before `stopScope`) across `unit` and all nested sibling scopes in `dirname(unit)` matching `${basename(unit, ".scope")}-*` (`scopeUnit` naming convention).
  - Track the highest observed `usage_usec` per seen scope (summing across the parent scope and every observed nested sibling scope so scopes that exit after being polled are not lost from the parent's total) and the running maximum of `memory.peak` summed across concurrently observed parent and nested sibling scopes; convert total `usage_usec` to integer `cpuMs` (`Math.round(usageUsec / 1000)`).
  - **Known lower-bound trade-off:** We intentionally avoid reintroducing `#2495`'s in-scope `HOLD` process to keep `supervise()` free of extra holder-process lifecycle complexity. Consequently, polled `cpuMs` and `peakMemBytes` are **lower bounds**: up to one `1000ms` interval of trailing CPU time can be missed on exit, and a very short gate or nested sibling scope that starts and exits entirely between two polls will not be observed (`null` if no poll ever sees the parent scope). That granularity is sufficient for `system-fleet.ts` and `ui_host_commands` ranking of heavy builds and test suites.
  - Handle missing or vanished cgroups fail-safely (`unlessRemoved` for `ENOENT`/`ENODEV`): retain the last polled sample when a scope disappears, and return `null` for both fields when no sample was readable (including non-Linux platforms or hosts without a systemd user manager).
  - Surface the measured `{ cpuMs, peakMemBytes }` from `supervise()` to `packages/cli/src/ci/gate.ts`.
- **`packages/cli/src/ci/gate.ts` (lines 650-675):**
  - Pass `cpu: observed.cpuMs ?? null` to `logWait` and merge `{ ...UNMEASURED, cpuMs: observed.cpuMs ?? null, peakMemBytes: observed.peakMemBytes ?? null }` into `logHostRun`, keeping the remaining unmeasured `commandMetrics` fields `null` and non-Linux platforms `null`.
- **Verification:**
  - Add unit tests for cgroup v2 `cpu.stat` (`usage_usec`) and `memory.peak` parsing, nested sibling scope discovery and aggregation (including vanished nested scopes), missing/vanished cgroup fail-safe handling (retaining the last polled sample, non-Linux staying `null`), and end-to-end `HostGateRun` / `logWait` population in `gate.ts`.
  - Confirm compatibility with `packages/server/src/endpoints/host-metrics.ts`, `packages/server/migrations/views/hosts.sql`, and `packages/server/dashboards/pages/system-fleet.ts` without schema migrations.
  - Run `just check` and `just test`.

## Related

- [Issue #2908](https://github.com/kixel-ai/quest/issues/2908) - observability audit that surfaced missing per-gate cgroup CPU and memory metrics
- [/quest/m0/expand-targeted-token-max-sessions.md](/quest/m0/expand-targeted-token-max-sessions.md) - sibling quest closing #2908
