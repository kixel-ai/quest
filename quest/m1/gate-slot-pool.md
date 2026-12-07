# [L] Replace quest gate heuristics with a finish-first slot pool

## Goal

Replace `quest gate`'s dynamic CPU-load, 60-second recent-admission, and peak-memory estimation heuristics with a hardware-sized heavy-command slot pool with finish-first queue priority (`land` > `iterate`/`review` on open PRs > new `quest-start` work), instant exit handoff, a simple `MemAvailable` safety floor, optional Linux `AllowedCPUs` (`cpuset`) partitioning across active slots, and ungated/separate handling for lightweight commands. Keep agent admission (`quest agent admit`) decoupled from heavy build slots so many agents can think and edit concurrently while active builds saturate 100% of host CPU without context-switching thrash.

Non-goals: removing process-tree supervision and teardown (`systemd-run --scope`, process groups, Windows Job Objects), removing `background.slice`/`nice` low priority, replacing `mbx`'s shared Rust compilation scheduler, or changing `kixel.quest` wait-duration schemas (handled in [Persist per-reason gate wait durations](/quest/m1/gate-wait-telemetry.md)).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after auditing 7 days of cross-host `quest/waits` logs showing 423h waiting vs 616h running, with macOS waiting longer than running and 162 sub-5s commands waiting >1m on a Linux workstation):

- ✅ Replace dynamic load/peak heuristics (`busyCpus`, `loadavg`, `SETTLE_MS = 5000`, `RECENT_MS = 60_000`, `gate-peaks.ts`, `standing()`, `busiest()`) with a fixed hardware-sized heavy slot pool + Linux `AllowedCPUs` partitioning + finish-first priority (rejected: patching the existing dynamic heuristics with bounded backfill and `os.cpus()` deltas; dropping admission queuing entirely and relying only on OS fair-sharing + OOM handling).
- ✅ North star: saturate 100% of host CPU without context-switching thrash, prioritizing finishing open PRs/quests over starting new ones, while keeping agent concurrency decoupled from build slots because agents spend most of their time waiting on models rather than running CI.

Implementation design:

1. **Slot pool & instant handoff (`packages/cli/src/gate.ts`):**
   - Derive the host's heavy slot count from hardware (usable RAM and physical cores, e.g., `1` on small hosts, `2` to `3` on 64 GiB / 16+ core hosts) with no per-repo or user config.
   - Replace the `SETTLE_MS`/`RECENT_MS` polling heuristic with a slot ledger + `MemAvailable >= floor` check so a freed slot admits the next queued caller immediately (sub-second handoff, no 5s settle delay and no 60s ghost slots after exit, and no 1-minute `loadavg` lag on macOS).
   - Delete `packages/cli/src/gate-peaks.ts` and the `busyCpus` / `standing()` / `busiest()` / `memory.peak` estimation code once superseded.
2. **Linux `AllowedCPUs` (`cpuset`) partitioning (`packages/cli/src/supervise.ts`, `gate.ts`):**
   - On Linux with cgroup v2 `cpuset`, give a lone running heavy slot all host CPUs so single-PR builds run at 100% speed; when multiple heavy slots run concurrently, assign disjoint `AllowedCPUs` slices (rebalancing when a slot exits) so concurrent builds never context-switch or thrash L2/L3 caches across each other.
3. **Finish-first priority ordering (`gate.ts`, `assets/skills/`):**
   - Order waiting callers in three tiers (FIFO within each tier, with a bounded starvation guard so lower tiers still make progress):
     1. `land` (`QUEST_GATE_PRIORITY=1`, landing/merge-queue checks)
     2. `finish` (existing open PR work: `quest-iterate`, `quest-review`, `quest-merge`, propagated via an env marker such as `QUEST_GATE_STAGE=finish`)
     3. `start` / default (new quest starts and ad-hoc checks)
4. **Lightweight commands & decoupled agent admission (`admission.ts`, `gate.ts`, `assets/CONTEXT.md`):**
   - Keep lightweight/short commands (e.g., `bun check`, single-file unit tests, `uv run`, cached `nix` metadata queries) out of the heavy slot queue (either ungated or in a separate non-blocking light pool) while retaining process-tree supervision and deadlines.
   - Keep `quest agent admit` bounded by host RAM (not heavy build slots) on Linux, macOS, and Windows so coordinators can keep enough agents in flight to feed the heavy slots continuously without blocking on an active build.
5. **Verification:**
   - Update `test/gate.test.ts` and `test/admission.test.ts` to cover slot handoff latency, finish-first priority ordering with anti-starvation, `MemAvailable` floor gating, Linux `AllowedCPUs` assignment/rebalancing, and decoupled agent admission.
   - Measure before/after wait-to-run ratio on a multi-agent workstation burst and record the numbers in PR `## Validation`.
