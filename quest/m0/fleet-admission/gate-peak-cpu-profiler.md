# [M] Learn per-task peak CPU reservations in quest gate

## Goal

Extend `quest gate`'s per-host local profiler (`MemoryProfile`) to measure and reserve learned tree-wide effective peak CPU cores for tasks whose `quest.toml` omits `cpus`, preventing `quest admit --try` and `quest gate` from over-admitting bursty multi-core jobs at the 4-CPU default while explicit `cpus` declarations always take precedence.

Non-goals: overriding explicit `cpus` declarations in `quest.toml`, lowering reservations below `COMMAND_CPUS`/`LIGHT_CPUS` or granting backfill via learned CPU values, mutating `profiles-v1-<host>.sqlite` in place across concurrent host binaries, or changing global default `COMMAND_CPUS` for unprofiled small commands.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` for [#3011](https://github.com/kixel-ai/quest/issues/3011)):

- ✅ Learn per-task windowed effective peak CPU cores from cgroup v2 `cpu.stat` (`usage_usec`) into a new versioned local SQLite file with rolling 20-sample `p90` and stale/reset expiry, applied only when `quest.toml` omits `cpus` (rejected: mutating `profiles-v1-<host>.sqlite`'s `PRAGMA user_version` in place, which fails concurrent older/newer `quest` binaries on shared hosts; globally raising `COMMAND_CPUS`, which starves lightweight tasks; overriding explicit `cpus`).

Root cause verified in code:

- PR [#2991](https://github.com/kixel-ai/quest/pull/2991) (`f8c3c5d40`) added `packages/cli/src/ci/memory-profile.ts:1-84` and `packages/cli/src/ci/gate-database.ts:1-117` (`profiles-v1-<host>.sqlite`), and `sized()` in `packages/cli/src/ci/gate.ts:451-474` applies learned memory only, leaving omitted `cpus` pinned to `cpus ??= declaredLight ? LIGHT_CPUS : COMMAND_CPUS` (`COMMAND_CPUS = 4`, `gate.ts:39`).
- Bursty multi-core proof and build tasks that omit `cpus` reserve only 4 CPUs while burning 12–44 cores, letting `quest admit --try` over-admit ~10 concurrent heavy workers before PSI catches up.

Implementation details:

- **Windowed peak CPU measurement in `CgroupMonitor`**: `packages/cli/src/sys/supervise.ts:269-384` already polls cgroup v2 `cpu.stat` (`usage_usec`) every 1s (`CGROUP_POLL_MS`) across parent and nested scopes. Compute windowed effective peak CPU cores—max `Δusage_usec / Δwall_usec` over a 5–10s sliding window, rounded up to whole cores—and expose `peakCpus: number | null` on `SuperviseMetrics`. Return `null` whenever a nested standalone gate ran (`this.nested`), matching `peakRssBytes` (`supervise.ts:233,382`) so nested gate reservations are never double-counted. Leave `peakCpus` `null` on platforms without cgroup v2 so admission falls back cleanly to baseline.
- **Versioned SQLite filename for shared-host safety**: `GateDatabase.#prepare` (`packages/cli/src/ci/gate-database.ts:81`) throws on `PRAGMA user_version` mismatch. To keep concurrent older and newer `quest` binaries working side by side on shared hosts, never bump `user_version` on `profiles-v1-<host>.sqlite` in place; store learned CPU profiles in a new versioned filename (either a dedicated `cpu-profiles-v1-<host>.sqlite` leaving `profiles-v1-<host>.sqlite` untouched, or a new `profiles-v2-<host>.sqlite` alongside `v1`) using `GateDatabase`'s `0o600` WAL + corrupt-DB quarantine lifecycle and hashed `(repo_key, command_key)` keys (never storing raw command arguments).
- **Rolling p90, elastic-worker guard, and stale/reset semantics**: store a rolling 20-sample window per `(repo_key, command_key)` computing nearest-rank `p90` effective CPU cores. Apply the same recording discipline as `MemoryProfile.record` (`memory-profile.ts:57-79`): ignore invalid/non-positive readings and cheap non-zero failures at or below baseline, while retaining successful runs, deadline expirations, and heavy failures above baseline; skip recording on pre-deadline cancellations (`gate.ts:598`). Add explicit stale/reset expiry semantics on `updated_at` (decay/TTL expiry so stale historical bursts expire cleanly once a task is simplified or stops running).
  - **Prevent elastic `QUEST_WORKERS` contamination**: when `quest test` runs a task with `task.cpus === null`, `leasedWorkers()` (`packages/cli/src/ci/test-workers.ts:47-54`) opportunistically grants `own.cpus + extra` workers from idle host capacity. Recording any run granted surplus workers would turn spare-CPU elasticity into a hard reservation (even a compliant suite can slightly exceed `grantedWorkers` from GC/JIT/parent threads and ceiling rounding) and let an inflated peak self-sustain. Pass the granted worker count from `packages/cli/src/ci/test.ts:1484-1500` into `gate()`/`record()` and **skip recording whenever `grantedWorkers > baselineCpus`** (comparing against `baselineCpus`, never the learned `reservation.cpus`). Standalone `quest gate` runs (no `grantedWorkers`) and constrained `quest test` runs without surplus (`grantedWorkers <= baselineCpus`) still record normally, catching bursty proof/build jobs without contaminating elastic suites.
- **Gate sizing, explicit precedence, and `light` backfill (`packages/cli/src/ci/gate.ts:451-474`)**:
  - When `options.cpus` is explicitly declared (`quest.toml` or CLI), use it directly; learned CPU never overrides an explicit declaration.
  - When `options.cpus` is omitted, compute `Math.max(baselineCpus, Math.min(host.cpuBudget, learnedCpus))`, where `baselineCpus = declaredLight ? LIGHT_CPUS : COMMAND_CPUS`. Learned values never lower below baseline and never grant `light = true` to a non-`declaredLight` task.
  - **Light backfill ceiling**: `LIGHT_CPUS = 1` leaves zero room for 1.x-core rounding jitter if `light` checks `cpus <= LIGHT_CPUS` after applying `Math.ceil` learned CPU. Define an explicit `LIGHT_BACKFILL_CPUS = 2` ceiling (matching `LIGHT_MEMORY`'s headroom above fast checks) so `declaredLight` tasks retain backfill at `backfills()` (`packages/cli/src/ci/gate.ts:369`) when learned CPU stays `<= 2`, while genuinely multi-core `quick` tasks (`> 2` learned cores) lose backfill so they cannot jump ahead of waiting builds. Explicit `cpus > LIGHT_CPUS` declarations remain non-light.
  - Keep profiling errors non-fatal (`profiling()` in `gate.ts:479-485`).
- **`leasedWorkers()` interaction (`packages/cli/src/ci/test-workers.ts:11-57` & `packages/cli/src/ci/test.ts:1484-1500`)**: when `own.task.cpus === null`, `admitted()` overwrites `queued.cpus = grant.grantedCpus` before calling `leasedWorkers()`. Verify and adjust if needed so raising `own.cpus` via learned CPU neither double-allocates `QUEST_WORKERS` past `cpuBudget` nor starves sibling `ready` batches.
- **Documentation**: update `docs/gate.md` to document learned peak CPU reservations, precedence with explicit `cpus`, elastic-worker sampling exclusion, light backfill ceiling, and stale/reset semantics.

Verification:

- Unit tests (extending `packages/cli/test/memory-profile.test.ts` or adding a dedicated CPU profile test suite) covering sliding-window `CgroupMonitor` `Δusage_usec / Δwall_usec` peak calculation, nested-gate exclusion, elastic `QUEST_WORKERS` surplus exclusion (skipping whenever `grantedWorkers > baselineCpus`, even when `peakCpus > grantedWorkers` or `reservation.cpus > grantedWorkers`, while still recording standalone `quest gate` and non-surplus `grantedWorkers <= baselineCpus` runs), rolling 20-sample `p90`, stale/reset expiry, corrupt-DB quarantine, explicit `cpus` precedence, light backfill retention (`<= 2` learned cores) and demotion (`> 2` learned cores), pre-deadline cancellation and crash recovery, and concurrent binary compatibility with `profiles-v1-<host>.sqlite`.
- Overlapping-gate replay tests simulating bursty multi-core proof/build jobs on both ARM and x86-64 host CPU budgets, verifying that learned reservations throttle over-admission before PSI saturation and that `leasedWorkers()` stays bounded without starvation.

## Closes

- [#3011](https://github.com/kixel-ai/quest/issues/3011)
