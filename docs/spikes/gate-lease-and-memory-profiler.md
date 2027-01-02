# Spike: SQLite lease ledger and peak-memory profiler for `quest gate` and `quest admit`

- **Date:** 2026-12-28
- **Status:** Complete
- **Recommendation:** **Adopt** (replace `Line("commands")` and `Line("agents")` with a unified SQLite WAL lease ledger + hybrid lifetime peak-memory reservation, keeping PR [#2893](https://github.com/kixel-ai/quest/pull/2893)'s reactive swap/PSI and OOM-retry guards as defense-in-depth)
- **Related:** [#2886](https://github.com/kixel-ai/quest/issues/2886), [#2884](https://github.com/kixel-ai/quest/issues/2884), PR [#2893](https://github.com/kixel-ai/quest/pull/2893)
- **Reproduction kit (archived, not kept in tree):** [`docs/spikes/gate-lease-and-memory-profiler/` at `7709be326`](https://github.com/kixel-ai/quest/tree/7709be32665d58720531c27f434d68fe9862d2a2/docs/spikes/gate-lease-and-memory-profiler) (`ledger.ts`, `worker.ts`, `verify-semantics.ts`, `simulate-workload.ts`)

## Summary & Verdict

**Adopt.** Replacing the two directory-polling ticket queues (`Line("commands")` and `Line("agents")` in `packages/cli/src/ci/gate.ts` and `packages/cli/src/ci/admission.ts`) with a single SQLite WAL lease ledger (`BEGIN IMMEDIATE`) and hybrid lifetime peak-memory reservations (`max(0, predictedPeak - currentScopeRss)`) eliminates the slow-ramp OOM cascade documented in [#2886](https://github.com/kixel-ai/quest/issues/2886) while cutting light `phase = "fast"` wait latency from `180–240s` p95 down to `1s` p95.

**Throughput trade-off and verification scope:** Eliminating OOM kills on a 60 GiB host (`36.2 GiB` `background.slice MemoryHigh`) when 8 heavy builds totaling `>100 GiB` peak arrive within 3 minutes necessarily serializes heavy builds: makespan increases from `1980s` (with 2 OOM kills) to `3120s` (`Hybrid (cold)`) and `3960s` (`Hybrid (warm)`), with heavy waits of `1120s–1340s` p50 and `1685s–2140s` max. All empirical tests in this spike ran on **Linux x86_64**; macOS (`vm_stat`) and Windows handle-cleanup / Job Object peak-memory behavior are design specifications to verify on native runners during Quest 1.

Key empirical findings:

1. **Reactive swap/PSI guards (PR [#2893](https://github.com/kixel-ai/quest/pull/2893)) alone cannot prevent slow-ramp OOM cascades.** Because `rattle` proof and fat-LTO `rustc` builds sit at `1.0–1.5 GiB` for 2–3 minutes before ramping to `8–21.5 GiB`, `RAMP_MS = 60s` expires while swap and memory PSI are still zero. Both `main` and PR [#2893](https://github.com/kixel-ai/quest/pull/2893) admit all 8 builds in Wave 1 concurrently, peaking at `63.3 GiB` demand (`15 GiB` swap) and triggering **2 `systemd-oomd` kills**. PR [#2893](https://github.com/kixel-ai/quest/pull/2893) *does* block new arrivals once swap/PSI builds (raising `lightWaitP95` from `180s` to `240s` instead of admitting into a `~2.5 GiB` `memory.current` gap while `6+ GiB` is swapped out) and stops OOM retry cascades — making it a valuable reactive backstop, not a substitute for lifetime peak reservations.
2. **Hybrid prediction (explicit declarations overriding learned `p90` peaks, plus fail-closed config for heavy repos) outperforms either source alone.**
   - `Explicit only` and `Hybrid (cold)` still cross `background.slice MemoryHigh` (`38.5 GiB`, `48s`, `4.8 GiB` swap) on the single undeclared `17 GiB` `rattle/verified` build; if *multiple* heavy targets are undeclared on a cold host, `Hybrid (cold)` degrades toward `Observed (cold)` (`1` OOM kill).
   - `Hybrid (warm)` achieves **0 OOM kills**, **0s above `MemoryHigh`** (`29.9 GiB` peak), **0.0 GiB swap**, and **`0s` `QUEST_GATE_PRIORITY=1` wait**.
   - To fail closed on heavy targets even on a cold host, heavy repos opt into `[gate] require_memory = true` in `quest.toml` so `quest check` rejects undeclared `phase = "main"` tasks.
3. **Strict FIFO head-of-line blocking starves light tasks under large reservations.** When a `20 GiB` build waits behind a `22 GiB` build on a `36.2 GiB` slice, strict FIFO stalls `300 MiB` `phase = "fast"` checks for **`1,305s` p50 / `2,070s` p95**. Starvation-free bounded light-task backfill (at most `2` concurrent `<= LIGHT_MEMORY` backfilled tasks, paused whenever the head waiter is `QUEST_GATE_PRIORITY=1` or would fit if backfilled tasks exited) drops light-task wait to **`0s` p50 / `1s` p95** with zero delay to heavy makespan (`3960s` unchanged) or priority checks (`0s`).
4. **SQLite WAL has higher burst tail latency than `Line` but is acceptable next to build durations.** Under a 32-process tight-loop burst (480 full lifecycles = 1,920 `BEGIN IMMEDIATE` transactions), SQLite WAL took `652 ms` wall time vs `74 ms` for `Line` (~9x slower), with `p50 = 0.20 ms`, `p95 = 55.1 ms`, `p99 = 330.5 ms`, `max = 629.7 ms`, `0` `SQLITE_BUSY` errors, and `0` leaked leases. Because `p99` exceeds `POLL_MS = 250 ms` under synthetic contention, synchronous `BEGIN IMMEDIATE` calls should stay off tight event-loop poll paths (use the existing backoff loop), where sub-second tail latency is negligible compared to 15s–20m builds.

---

## 1. Workload Replay Simulation

### Host & Workload Profile

Replayed the 2026-12-28 `fedora`/`desktop` incident profile ([#2886](https://github.com/kixel-ai/quest/issues/2886)) at 1-second discrete-event resolution (`bun run simulate-workload.ts` at [`7709be326`](https://github.com/kixel-ai/quest/blob/7709be32665d58720531c27f434d68fe9862d2a2/docs/spikes/gate-lease-and-memory-profiler/simulate-workload.ts)) on a `60 GiB` RAM / `15 GiB` swap / 32-CPU (`slots = 16`) Linux host with `background.slice MemoryHigh = 36.2 GiB` and `6.0 GiB` non-gated OS/agent baseline RSS. Under `MemoryHigh` reclaim, excess `background.slice` demand pages out to swap while `memory.current` hovers near `~93%` of `MemoryHigh` (`~33.7 GiB` RAM + swap spillover, matching the live 2026-12-28 `fedora` snapshot of `33.8 GiB` RAM + `6.7 GiB` swap):

- **Wave 1 (`t = 0..175s`):** 8 slow-ramping builds arriving 25s apart: `rattle/verdict` (`21.5 GiB` peak, declared `22G`), `rattle/proof_terms` (`19.0 GiB`, declared `20G`), `rattle/verified` (`17.0 GiB`, **intentionally undeclared**), `rattle/simplify` (`16.0 GiB`, declared `17G`), and 4x `rattle/antt_elab` (`8.2 GiB`, declared `10G`), each sitting at `1.0–1.5 GiB` for 2–3 minutes before ramping.
- **Priority landing check (`t = 120s`):** 1 `QUEST_GATE_PRIORITY=1` check (`3.5 GiB` peak, declared `4G`, 60s).
- **Wave 2 (`t = 1200..1220s`):** Second `rattle/verdict` + `rattle/verified` to measure cold-start learning from Wave 1.
- **Nested `quest test` fan-out (`t = 140s`, `420s`):** 2 parent runs (`4 GiB`), each spawning 4 parallel child tasks (2x `4.5 GiB` Cargo builds + 2x `300 MiB` fast checks).
- **Light `phase = "fast"` checks:** 24 tasks (`300 MiB` peak, 15s duration) arriving every 60s (`t = 30..1410s`), plus 4 nested fast checks (28 total).

### Results (with Starvation-Free Bounded Light Backfill for Prototype Policies)

| Policy | Makespan | Peak `bg.slice` Demand | Peak Host Demand | Peak Swap | Sec > `MemoryHigh` (36.2 GiB) | Sec > 90% RAM+Swap | OOM Kills | Priority Wait | Light Wait p50 / p95 | Heavy Wait p50 / max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main` baseline (`4 GiB` / 60s `RAMP_MS`) | 1980s | 63.3 GiB | 69.3 GiB | 15.0 GiB | 386s | 2s | **2** | 0s | 0s / 180s | 0s / 0s |
| PR [#2893](https://github.com/kixel-ai/quest/pull/2893) (swap/PSI + inherited slot, `4 GiB` / 60s) | 1980s | 63.3 GiB | 69.3 GiB | 15.0 GiB | 386s | 2s | **2** | 0s | 0s / 240s | 0s / 0s |
| Prototype: Explicit only | 3120s | 38.5 GiB | 44.5 GiB | 4.8 GiB | 48s | 0s | **0** | 0s | 0s / 1s | 1120s / 1685s |
| Prototype: Observed (cold start) | 1980s | 63.2 GiB | 69.2 GiB | 15.0 GiB | 471s | 1s | **1** | 0s | 0s / 415s | 0s / 525s |
| Prototype: Observed (warm `p90`) | 3720s | 30.0 GiB | 36.0 GiB | 0.0 GiB | 0s | 0s | **0** | 0s | 0s / 150s | 1100s / 1900s |
| Prototype: Hybrid (cold cache) | 3120s | 38.5 GiB | 44.5 GiB | 4.8 GiB | 48s | 0s | **0** | 0s | 0s / 1s | 1120s / 1685s |
| **Prototype: Hybrid (warm `p90`)** | **3960s** | **29.9 GiB** | **35.9 GiB** | **0.0 GiB** | **0s** | **0s** | **0** | **0s** | **0s / 1s** | **1340s / 2140s** |

### Head-of-Line Sensitivity: Strict FIFO vs Bounded Light-Task Backfill

| Policy | Light Wait p50 / p95 (Strict FIFO) | Light Wait p50 / p95 (Bounded Backfill) | Heavy Makespan Delta |
| --- | ---: | ---: | ---: |
| Prototype: Explicit only | 1050s / 1590s | 0s / 1s | 0s (3120s) |
| Prototype: Observed (warm `p90`) | 1110s / 1830s | 0s / 150s | 0s (3720s) |
| Prototype: Hybrid (warm `p90`) | **1305s / 2070s** | **0s / 1s** | **0s (3960s)** |

**Backfill invariant (prevents heavy starvation even under continuous light-task streams):** A queued task with `predictedBytes <= LIGHT_MEMORY` may backfill ahead of queued heavy tasks *only* when:
1. Fewer than `2` backfilled tasks are currently running,
2. The head-of-line waiter is not `QUEST_GATE_PRIORITY=1`, and
3. The head-of-line waiter would *still* not fit even if every currently backfilled task exited (`effAvailable - nonBackfilledRunningReserved < headWaiter.predictedBytes`).

The moment a running heavy build exits and frees enough headroom for the head waiter, backfill stops immediately so a steady stream of `1 GiB` JS test suites cannot starve a queued `20 GiB` build.

---

## 2. Cross-Platform & Failure Semantics

All tests below ran on Linux x86_64 (`bun run verify-semantics.ts` at [`7709be326`](https://github.com/kixel-ai/quest/blob/7709be32665d58720531c27f434d68fe9862d2a2/docs/spikes/gate-lease-and-memory-profiler/verify-semantics.ts)) against `bun:sqlite` (`PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA busy_timeout = 5000`, `BEGIN IMMEDIATE`).

### 2.1 SQLite WAL Lock Contention vs `Line` Directory Polling

| Backend | Concurrent Procs | Total Lifecycles | Wall Time | p50 | p95 | p99 | Max | `SQLITE_BUSY` | Leaked Leases |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite WAL (`BEGIN IMMEDIATE`) | 16 | 320 | 253 ms | 0.12 ms | 3.43 ms | 105.18 ms | 230.61 ms | **0** | **0** |
| `Line` (`writeFileSync(wx)`) | 16 | 320 | 49 ms | 0.13 ms | 3.37 ms | 8.92 ms | 16.33 ms | n/a | 0 |
| SQLite WAL (`BEGIN IMMEDIATE`) | 32 | 480 | 652 ms | 0.20 ms | 55.10 ms | 330.46 ms | 629.71 ms | **0** | **0** |
| `Line` (`writeFileSync(wx)`) | 32 | 480 | 74 ms | 0.22 ms | 9.41 ms | 14.92 ms | 18.30 ms | n/a | 0 |

Tail latency is significantly higher than `Line` under a 32-process synthetic write storm because `BEGIN IMMEDIATE` serializes atomic check-and-admit + profile persistence across all callers. That overhead is acceptable next to build durations, provided admission polling keeps the existing backoff loop rather than running synchronous transactions on tight event-loop timers.

### 2.2 Two-Phase Crash / `SIGKILL` Reaping & Schema Safety

- **Two-phase reaping (no unreserved orphan window):** `claimDead()` marks dead rows that have a cgroup `unit` as `state = 'reaping'` inside the transaction (keeping their memory reservation visible while `stopScope(unit)` runs outside the write lock), then deletes the row in `finishReap(id)` only after `stopScope` confirms teardown. If the reaper itself is killed mid-teardown, a stale `reaping` row (`> 15s`) is retried by the next caller. Verified with a real `SIGKILL`ed worker (`beforeKill = 1`, `claimedCount = 1`, `stateWhileStopping = "reaping"`, `afterFinishReap = 0`).
- **PID-namespace & schema-version isolation:** Name the DB file `gate-v<SCHEMA_VERSION>-<host>[-pid<ns>].sqlite` (verified on Linux PID namespace `4026531836`). Putting the schema version in the filename — rather than copying `disk-cache.ts`'s `DROP TABLE` on `user_version` mismatch — ensures an installed `quest` and a newer source checkout sharing a host never wipe each other's live reservations. On unrecoverable DB corruption, quarantine the corrupt file rather than dropping live state silently.
- **Heartbeat expiry when `pid_start` is unavailable (macOS/Windows):** Verified in simulation (`pid_start = null`): lease stays live at `t = 0` and is reaped at `t = 61s` (`> 3 * REFRESH_MS`).

### 2.3 Platform Design Notes (Unverified on Native macOS/Windows)

- **Windows:** Register the ledger with `packages/cli/src/sys/sqlite-caches.ts` (`openSqliteCaches` / `closeSqliteCaches`) so every CLI exit closes the SQLite handle cleanly. Native Windows testing (handle close + Job Object `PeakJobMemoryUsed`) is required in Quest 1/2.
- **macOS:** Keep `readDarwinMemory()` (`vm_stat`), `darwinPressure()`, and `idleFloor = false` unchanged. Do **not** use `ru_maxrss` for peak-memory learning: it reports only the largest single process rather than a process tree (e.g., 8 parallel `rustc` processes), which would under-predict and admit too many builds. Skip learned-peak updates on platforms without cgroup or Job-Object tree-wide peak accounting (falling back to explicit declarations and `COMMAND_MEMORY`).
- **Linux `memory.peak` & nested-scope RSS:** Because `supervise.ts` launches scopes with `systemd-run --scope --collect`, systemd can remove a scope immediately on normal exit before a post-exit read of `memory.peak`. Sample both `memory.current - file_cache` and `memory.peak` periodically on the running heartbeat (e.g., every 5s), summing across the parent scope **and** all sibling nested scopes sharing its `<parent-stem>-*` prefix (`scopeUnit` in `supervise.ts`), and retain the running maximum so normal exits never lose the sample and inherited child RSS is never double-counted.
- **Read-only `$XDG_STATE_HOME` sandboxes:** Keep `gateDirectory()`'s `tmpdir()` fallback with the one-time warning on `EACCES`/`EPERM`/`EROFS`.

### 2.4 1-Slot & Saturated-Host Nested `quest test` Deadlock Freedom

Verified on a `1-slot`, memory/CPU-saturated host (`available = 2 GiB`, `memSaturated = true`, `cpuSaturated = true`):
- Parent `P` holding `QUEST_GATE_LEASE=<parent-id>` spawns 4 parallel child batches; on round 1, batch 1 immediately claims `inherits_parent = 1`, batches 2–4 remain `queued`, and all 4 complete sequentially via inherited handoff with **zero deadlocks**.
- On a roomy host (`slots = 4`, `40 GiB` free), batch 1 inherits and batch 2 acquires a fresh parallel lease (`inherits_parent = 0`).
- **Parent-budget extension:** If the sole inherited child's `predicted_bytes` exceeds the parent's, it still starts immediately (never deadlocking on a 1-slot host) and raises the parent's effective `predicted_bytes` to `max(parent, child)`, while live RSS sums both the parent scope and its nested sibling scopes so the child's memory is never double-counted.

### 2.5 Upgradeable Agent Leases & Separate Env Vars

Verified 5-way `quest admit --try` burst against `16 GiB` headroom:
- Transactions 1–4 atomically claim `kind = 'agent', state = 'pending'` leases; transaction 5 immediately returns `{ ok: false, reason: "memory" }`.
- Using **two distinct env vars** avoids conflating pending agent leases with nested command parents:
  - `QUEST_GATE_ADMIT_LEASE=<agent-id>`: set by a coordinator/dispatcher from `quest admit --try --print-lease`. The first `quest gate` upgrades it in place **only** if the row exists with `kind = 'agent' AND state = 'pending'`. A second parallel `quest gate` in the same worker (or any gate after the first finishes, expires, or runs in another PID namespace) sees no matching pending agent row and creates a normal top-level command lease (`secondIsSeparateTopLevel = true`).
  - `QUEST_GATE_LEASE=<cmd-id>`: set *only* by an enclosing `quest gate` for its child process. Nested gates look up `kind = 'command' AND state = 'running'`; if missing (e.g., different PID namespace or expired), they fall back to a normal top-level command lease.

---

## 3. API & Rollout Impact

### CLI, Config, and Environment Surface

1. **`quest gate --memory <size>`:** Add `memory` to `GATE_OPTIONS` in `packages/core/src/wrappers.ts` and `GATE_PARSERS` in `packages/cli/src/commands/gate.ts` (IEC/SI sizes like `512M`, `4G`, `20G`, `20GiB`; fail loud with `UsageError` on invalid/non-positive values).
2. **`quest.toml` `memory = "<size>"` and `[gate] require_memory`:** Add optional `memory` to `[tests.<name>]` / `[setup.<name>]` and optional `[gate] require_memory = true` (fail-closed validation in `quest check` for heavy repos like `rattle`) in `packages/core/src/manifest.ts`; wire into `packages/cli/src/ci/test.ts`.
3. **Oversized explicit reservations** *(superseded: explicit `--memory` / `quest.toml` `memory` declarations above usable host memory are now refused immediately before queueing; see [`docs/gate.md`](../gate.md#reservations))*: When a committed `memory = "20G"` exceeds a small host's or slice's total capacity (e.g., a 16 GiB Linux laptop where `idleFloor = true`), clamp the effective reservation to the host/slice cap **when running alone** (`running === 0 && ahead === 0`) and warn once on stderr, rather than hanging forever waiting for memory that cannot exist; concurrent heavy jobs still queue behind it.
4. **Environment variables:** Both `QUEST_GATE_LEASE` and `QUEST_GATE_ADMIT_LEASE` are already carried automatically by the `QUEST_GATE_` prefix in `SHELL_LIVE_PREFIXES` (`packages/cli/src/ci/task-cache.ts:876`). Update all `QUEST_GATE_ADMITTED` call sites, including `packages/test-support/src/preload.ts:35` and `scripts/release/gate-check.sh:10`.
5. **`quest admit --try` & `--probe`:** Preserve exit codes (`0`/`3`) and `quest admit --probe` / `quest gate status` JSON compatibility. Add `--print-lease` to `quest admit --try` to print the `agent-<uuid>` ID on stdout.
6. **`QUEST_GATE_PRIORITY=1`:** Stored in `leases.priority`; priority leases order ahead of non-priority queued leases, bypass slot limits and non-priority waiters, pause light backfill, and wait only on available memory minus running reservations (`0s` wait in the replay).
7. **Profile keying:** Key `memory_profiles` by `(git_common_dir_or_remote_hash, task_or_command_key)` — **not** per-worktree root path — so fresh agent worktrees immediately reuse peaks learned in sibling worktrees.

### Deleting `Line` Cleanly

`Line` is referenced only in `packages/cli/src/ci/{gate,admission}.ts` and 5 unit test files (`gate.test.ts`, `gate-line.test.ts`, `gate-shared.ts`, `admission.test.ts`, `test-admission.test.ts`). It can be deleted cleanly with zero shims or migrations.

---

## 4. Go / No-Go Decision & Follow-up Quest Outline

**Verdict: Adopt.** Recommended split into two independently landable quests (with Quest 1 self-contained and Quest 2 closing [#2886](https://github.com/kixel-ai/quest/issues/2886)):

1. **Quest 1 (`[M]`):** *Replace `Line` with SQLite WAL lease ledger, live scope-RSS reservations, explicit `memory`, and `QUEST_GATE_LEASE`*
   - Implement `packages/cli/src/ci/lease-ledger.ts` (`bun:sqlite` WAL, `BEGIN IMMEDIATE`, versioned DB filename, `closeSqliteCaches`, PID-namespace isolation, two-phase `reaping` + `stopScope`).
   - Add `--memory <size>` (`GATE_OPTIONS`), `quest.toml` `memory` + `[gate] require_memory`, oversized-reservation solo clamping, and periodic live RSS polling across parent + nested sibling scopes (`current_rss_bytes`) so `max(0, predictedPeak - currentScopeRss)` never double-counts RSS.
   - Implement starvation-free bounded light backfill, `QUEST_GATE_PRIORITY=1` ordering, `QUEST_GATE_LEASE` / `QUEST_GATE_ADMIT_LEASE` handoff (`quest admit --try --print-lease`, addressing the burst-dispatch half of [#2884](https://github.com/kixel-ai/quest/issues/2884)), and keep PR [#2893](https://github.com/kixel-ai/quest/pull/2893)'s swap/PSI + OOM-retry guards.
   - Delete `Line` and `test.ts`'s ad-hoc `inheritedSlot` race; update `preload.ts` and `gate-check.sh`; verify native macOS and Windows behavior on CI/host runners.
2. **Quest 2 (`[S]`, closes [#2886](https://github.com/kixel-ai/quest/issues/2886)):** *Local tree-wide peak-memory profiler (`memory_profiles`) for `quest gate`*
   - Poll Linux cgroup `memory.peak` across parent + nested sibling scopes during execution (and Windows Job Object `PeakJobMemoryUsed` where available; skip single-process `ru_maxrss` on macOS) and persist rolling 20-sample `p90` peaks keyed by shared repo identity (Git common dir) + task/command key.
   - Wire hybrid prediction: explicit `--memory` / `quest.toml` `memory` overrides learned `p90`; undeclared tasks fall back to `min(sliceCap, ceil(p90 * 1.1))` once `>= 1` sample exists, else `COMMAND_MEMORY` / `LIGHT_MEMORY`.
