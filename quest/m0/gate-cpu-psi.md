# [M] Guard quest gate and admit --probe with Linux CPU PSI

## Goal

Read Linux CPU PSI (`some avg10` and `avg60`) without sleeping in `quest gate` and `quest gate admit --probe`, expose CPU pressure and readiness (`reason: "load"`) for `/quest-yolo` placement, and hold non-priority, non-idle-head gated admissions while the host is CPU-starved, reusing existing `WaitReason = "load"` with no telemetry schema change.

Non-goals: subtracting `/proc/stat` busy cores or cgroup CPU rates from `quest gate`'s historical `runningCpu` budget (unlike measurements); depending on the optional host-metrics daemon ([live-hosts/README.md](/quest/m1/live-hosts/README.md)); changing ClickHouse or `POST /ingest/host-metrics` wire schemas; or adding OS-specific CPU pressure guards on macOS/Windows where kernel PSI does not exist.

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2124](https://github.com/kixel-ai/quest/issues/2124)): ✅ implement the Linux CPU PSI guard and probe together, dropping `/proc/stat` and cgroup CPU subtraction (rejected: splitting probe-first/guard-second, implementing the full proposal with `/proc/stat` or cgroup subtraction, or closing).

Observed problem in `#2124`: a 64-vCPU Linux host running non-gate CI/land/VM workloads alongside gated proof runs reached load average 117–157 and 16.5%–42.9% CPU PSI `some` stall while `quest gate admit --probe` still reported `"ready": true` (`runningCpu: 38.63` vs `budget: 128`), causing both `quest gate` and `/quest-yolo` to keep admitting work onto a saturated host.

This quest explicitly authorizes updating `assets/skills/yolo.md`, `test/skills.test.ts`, and `README.md` alongside the CLI changes.

Implementation guidance:

- **Sleep-free Linux CPU PSI reader (`packages/cli/src/gate.ts`):**
  - Add `cpuPressure({ proc, cgroups, uid })` mirroring `memoryPressure()`: read `/proc/pressure/cpu` (and, when `uid` is set, `background.slice`'s `cpu.pressure` if present, taking the max of each window so both host-wide non-gate saturation and slice CPU quota stalls are caught) and parse `some avg10` and `some avg60` in percent without sleeping.
  - Return `null` on non-Linux or when PSI files return `ENOENT` / `EOPNOTSUPP` (no PSI or `psi=0`), preserving existing admission behavior when unavailable; fail loud on malformed PSI file content.
  - Add `cpuPressure()` to `Host` (wired in `fileHost`) so unit tests inject deterministic readings.
- **CPU PSI admission guard (`packages/cli/src/gate.ts`):**
  - Restore `"load"` in `Waiting` (`export type Waiting = WaitReason`, reusing `WAIT_REASONS = ["load", "memory", "queue"]` in `packages/core/src/core/host-metrics.ts` and `observed.waited = { load: 0, queue: 0, memory: 0 }` with zero wire or ClickHouse schema changes).
  - In `admit()`, hold non-priority, non-idle-head callers (`lane !== "priority" && !head`, keeping priority and idle-head fairness so an overloaded host never permanently strands work) with `reason = "load"` while Linux CPU PSI exceeds the guard threshold (use `avg10` and `avg60`, calibrated against quiet hosts, hosts where gated jobs alone fill the `2×` budget tuned in [#1604](https://github.com/kixel-ai/quest/pull/1604)/[#1775](https://github.com/kixel-ai/quest/pull/1775), and observed 16.5%–42.9% external saturation so brief bursts do not flap, self-load does not throttle below target throughput, and cooldown recovers cleanly once pressure drops).
  - Poll on `POLL_MS` when waiting on `"load"` (same as `"memory"`, not blocking solely on ledger publish, since non-gate workloads release CPU without touching the gate ledger), add a clear `notices.load` message, and log `waitReason: "load"` and `waited.load` in `host-runs/`.
- **Agent admission and `--probe` (`packages/cli/src/admission.ts`, `packages/cli/src/main.ts`):**
  - Expose Linux CPU PSI (`avg10`, `avg60`, or `null` when unavailable) in `probe()` / `quest gate admit --probe` JSON without breaking existing fields (`memory`, `pending`, `cpu.{budget,running,runningCpu,queued,queuedCpu,backlog}`, `ready`, `reason`).
  - Mark `ready: false` with `reason: "load"` in `evaluate()` when CPU PSI trips the guard so `quest gate admit` (and `--try`) defers new agent launches on CPU-starved hosts, prints a `"load"` notice, and records `waitReason: "load"` in `HostAdmitWait` (which already validates against `WAIT_REASONS`).
- **`/quest-yolo` placement and docs (`assets/skills/yolo.md`, `packages/cli/src/main.ts`, `README.md`):**
  - Update `assets/skills/yolo.md` so host ranking prefers lower CPU PSI pressure alongside memory headroom and no CPU backlog, while `ready: false` (`reason: "load"`) prevents placing new agents on CPU-starved hosts.
  - Update `quest gate --help` and `README.md` to document CPU PSI guarding and probe output.
- **Tests (`test/gate.test.ts`, `test/admission.test.ts`, `test/skills.test.ts`):**
  - `cpuPressure()` parsing (`some avg10`/`avg60`, host + slice max, `ENOENT`/`EOPNOTSUPP` -> `null`, malformed text error).
  - `gate.admit`: non-gate CPU PSI saturation defers queued and light callers with `reason: "load"`, wakes on poll after pressure drops, preserves `priority` and idle-head bypass, and logs `waitReason: "load"` / `waited.load` accepted by `parseHostLogEntry`.
  - `admission.probe` & `admission.admit`: reports CPU PSI, returns `ready: false` / `reason: "load"` under saturation, records `agent-admit` `waitReason: "load"`, and stays unaffected when PSI is `null`.

## Closes

- [#2124](https://github.com/kixel-ai/quest/issues/2124)

## Related

- [Live host metrics over MoQ](/quest/m1/live-hosts/README.md) - CLI gate and admission stay daemon-free
