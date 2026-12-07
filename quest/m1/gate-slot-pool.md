# [L] Replace quest gate heuristics with a finish-first slot pool

## Goal

Replace `quest gate`'s dynamic CPU-load, 60-second recent-admission, and page-cache-inflated peak-memory heuristics with a hardware-sized heavy-command slot pool with finish-first queue priority (`finish` work on open PRs ahead of new `quest-start` work, while `QUEST_GATE_PRIORITY=1` land checks stay admitted past the slot cap on memory floor alone), instant exit handoff, a cgroup-aware memory floor, optional Linux `AllowedCPUs` (`cpuset`) partitioning for non-`mbx` heavy workloads, and ungated/separate handling for lightweight commands. Keep agent admission (`quest agent admit`) decoupled from heavy build slots so many agents can think and edit concurrently while active builds saturate 100% of host CPU without context-switching thrash.

Non-goals: removing process-tree supervision and teardown (`systemd-run --scope`, process groups, Windows Job Objects), removing `background.slice`/`nice` low priority, replacing `mbx`'s shared Rust compilation scheduler, or changing `kixel.quest` wait-duration schemas (handled in [Persist per-reason gate wait durations](/quest/m1/gate-wait-telemetry.md)).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after auditing 7 days of cross-host `quest/waits` logs showing 423h waiting vs 616h running, with macOS waiting longer than running and 162 sub-5s commands waiting >1m on a Linux workstation):

- ✅ Replace dynamic load/peak heuristics (`busyCpus`, `loadavg`, `SETTLE_MS = 5000`, `RECENT_MS = 60_000`, `gate-peaks.ts`, `standing()`, `busiest()`) with a fixed hardware-sized heavy slot pool + finish-first priority + optional Linux `AllowedCPUs` partitioning (rejected: patching the existing dynamic heuristics with bounded backfill and `os.cpus()` deltas; dropping admission queuing entirely and relying only on OS fair-sharing + OOM handling).
- ✅ North star: saturate 100% of host CPU without context-switching thrash, prioritizing finishing open PRs/quests over starting new ones, while keeping agent concurrency decoupled from build slots because agents spend most of their time waiting on models rather than running CI.

Implementation design:

1. **Slot pool, memory safety, and instant handoff (`packages/cli/src/gate.ts`):**
   - Derive the host's heavy slot count conservatively from hardware (`usableMemory(uid)` and physical cores) so concurrent worst-case peak working sets stay inside usable memory (e.g., `floor(usableMemory / 24 GiB)` clamped to at least `1` and bounded by cores, yielding `1` on <=32 GiB hosts and `2` on 64 GiB hosts; never admitting 3+ concurrent builds that can OOM together).
   - Keep the memory safety floor cgroup-aware by reading the existing `linuxMemory({ uid }).available` (which accounts for `background.slice`'s `memory.high`/`memory.max` headroom) on Linux and `process.availableMemory()` on Windows, rather than raw host `MemAvailable`.
   - Replace the `SETTLE_MS`/`RECENT_MS` polling heuristic with a slot ledger so a freed slot admits the next queued caller immediately (sub-second handoff, no 5s settle delay, no 60s ghost slots after exit, and no 1-minute `loadavg` lag on macOS).
   - Delete `packages/cli/src/gate-peaks.ts` and the `busyCpus` / `standing()` / `busiest()` / `memory.peak` estimation code once superseded.
   - Until [Persist per-reason gate wait durations](/quest/m1/gate-wait-telemetry.md) extends `WAIT_REASONS`, report slot waits as `"queue"` in `HostGateRun.waitReason` so existing server validation continues accepting every upload.
2. **Preserve `land` bypass & add finish-first priority (`gate.ts`, `main.ts`, `assets/skills/`):**
   - Keep `QUEST_GATE_PRIORITY=1` (merge-queue and land-daemon checks) admitted immediately past the slot cap, waiting only for the cgroup-aware memory floor and exempt from any starvation guard, matching `gate.ts:1030-1035` and `main.ts:302`.
   - Order non-land waiting callers in two tiers (FIFO within each tier, with a bounded starvation guard so lower-tier work still makes progress):
     1. `finish` (existing open PR work: `quest-iterate`, `quest-review`, `quest-merge`, propagated via `QUEST_GATE_STAGE=finish`)
     2. `start` / default (new quest starts and ad-hoc checks)
3. **Linux `AllowedCPUs` (`cpuset`) partitioning for non-`mbx` workloads (`packages/cli/src/supervise.ts`, `gate.ts`):**
   - Do **not** apply parent `AllowedCPUs` partitioning to `mbx`-managed Rust builds: `mbx` already coordinates machine-wide compilation across checkouts and [mbx-scheduler](/quest/m1/mbx-scheduler.md) records stalls when parent `cpuset`s constrain its worker pool.
   - For non-`mbx` heavy scopes on Linux when `cgroup.controllers` delegates `cpuset` to `user@.service`, give a lone running slot all host CPUs and split into disjoint `AllowedCPUs` slices when multiple non-`mbx` heavy slots run concurrently (rebalancing on exit). When `cpuset` is not delegated (stock systemd hosts), fall back cleanly to the slot pool without claiming `cpuset` isolation (note the host-configuration dependency for enabling `cpuset` delegation on Linux workstations).
4. **Lightweight commands & decoupled agent admission (`admission.ts`, `gate.ts`, `assets/CONTEXT.md`):**
   - Keep lightweight/short commands (e.g., `quest check`, `bun check`, single-file unit tests, `uv run`) out of the heavy slot queue while retaining process-tree supervision and deadlines.
   - Keep `quest agent admit` bounded by host RAM (not heavy build slots) across Linux, macOS, and Windows so coordinators can keep enough agents in flight to feed the heavy slots continuously without blocking on an active build.
5. **Verification:**
   - Update `test/gate.test.ts` and `test/admission.test.ts` to cover slot handoff latency, `QUEST_GATE_PRIORITY=1` slot bypass, finish-first priority ordering with anti-starvation, cgroup-aware memory floor gating, `cpuset` assignment/fallback (and exemption for `mbx` scopes), and decoupled agent admission.
   - Measure before/after wait-to-run ratio on a multi-agent workstation burst and record the numbers in PR `## Validation`.

## Related

- [mbx-scheduler](/quest/m1/mbx-scheduler.md) - documents why parent `cpuset` constraints stall `mbx`'s machine-wide worker pool
