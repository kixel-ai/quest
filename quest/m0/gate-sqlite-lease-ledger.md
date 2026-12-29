# [M] SQLite WAL gate lease ledger with CPU and memory reservations

## Goal

Replace the two directory-polling ticket queues (`Line("commands")` and `Line("agents")`) with a unified SQLite WAL lease ledger supporting lifetime peak-memory reservations (`--memory`, `quest.toml` `memory`, `[gate] require_memory = true`) and explicit per-command CPU reservations (`--cpus`, `quest.toml` `cpus`) against a `1 * hostCpus()` CPU budget, with 1-CPU declared-light tasks, starvation-free bounded light backfill, `QUEST_GATE_PRIORITY=1` ordering, and `QUEST_GATE_LEASE` / `QUEST_GATE_ADMIT_LEASE` handoff.

Non-goals: recording learned per-repo peak-memory history in `memory_profiles` (tracked in [Local tree-wide peak-memory profiler for quest gate](/quest/m0/gate-peak-memory-profiler.md)); enforcing Linux cgroup `CPUQuota` (keep reservation-only CPU accounting plus existing `CPUWeight=100` and `QUEST_WORKERS`); editing `packages/cli/assets/AGENTS.md` or `packages/cli/assets/skills/yolo.md` before a release containing `--print-lease` rolls out across hosts (tracked as a post-release follow-up requiring transcript audit and maintainer approval per `AGENTS.md`); modifying downstream repositories' `quest.toml` files in this PR (file follow-up issues in `kixel-ai/rattle2` and `kixel-ai/rind` once `--cpus` and `--memory` ship).

## Plan

Decided 2026-12-29 (maintainer, `/quest-import` of [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934) adopting [SQLite lease ledger and peak-memory profiler spike](/docs/spikes/gate-lease-and-memory-profiler.md)):

- ✅ Replace `Line("commands")` and `Line("agents")` with the adopted SQLite WAL lease ledger supporting BOTH `--memory` and `--cpus` reservations, following [Gate admit sustained backlog and settling throttle](/quest/m0/gate-admit-sustained-backlog.md) (alternatives: admit-fix-only; bolt `--cpus` onto `Line`; close `#2934`).
- ✅ Set the default CPU budget to `1 * hostCpus()` clamped `>= COMMAND_CPUS` (with solo deadlock escape when `--cpus > budget`), using `1` CPU for declared-light tasks (`phase = "fast"` / `quick`, or explicit `<= LIGHT_MEMORY`) and `4` CPUs (`COMMAND_CPUS`) otherwise (alternatives: keep `2 * hostCpus()`).
- ✅ Expose optional `cpus` and `memory` on `[tests.*]` / `[setup.*]` plus `[gate] require_memory = true` in `quest.toml` alongside CLI `quest gate --cpus` and `--memory`, as a scaling fix under `VISION.md` (alternatives: CLI flags only).

### 1. SQLite WAL lease ledger (`packages/cli/src/ci/lease-ledger.ts`)

- Implement a unified ledger backed by `bun:sqlite` (`PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA busy_timeout = 5000`, atomic `BEGIN IMMEDIATE` transactions) replacing `Line("commands")` and `Line("agents")`.
- Store the database in `gateDirectory([], env)` (`packages/cli/src/ci/gate-directory.ts:18-35`, preserving its `tmpdir()` fallback and one-time stderr warning on `EACCES`/`EPERM`/`EROFS`) using a schema-versioned, PID-namespace-isolated filename: `gate-v<SCHEMA_VERSION>-<host>[-pid<ns>].sqlite` (reusing Linux `pidNamespace()` from `packages/cli/src/ci/gate.ts:101-108`). Never `DROP TABLE` on `user_version` mismatch so an installed `quest` and a newer checkout sharing a host never wipe each other's live leases.
- On unrecoverable SQLite corruption (`SQLITE_CORRUPT` / `SQLITE_NOTADB`), quarantine the corrupt database (and `-wal`/`-shm` sidecars) by renaming to a timestamped `.corrupt` path, warn on stderr, and initialize a fresh database rather than silently dropping live state.
- Register every open ledger handle in `openSqliteCaches` (`packages/cli/src/sys/sqlite-caches.ts:2-7`) so `closeSqliteCaches()` (`packages/cli/src/main.ts:89`, `packages/land/src/bin.ts:42`) closes SQLite handles cleanly before process exit (required on Windows).
- Keep the existing backoff polling loops (`admissionBackoff` in `gate.ts:469-472`, `AGENT_POLL_MS = 5000` in `admission.ts:28`); never run synchronous `BEGIN IMMEDIATE` transactions on tight event-loop timers (spike §2.1 measured 32-process burst `p99 = 330.5 ms`).
- Schema (`leases` table, `SCHEMA_VERSION = 1`):
  - `id` (`TEXT PRIMARY KEY`, e.g., `cmd-<uuid>` or `agent-<uuid>`), `seq` (`INTEGER` monotonic FIFO order), `kind` (`'command' | 'agent'`), `state` (`'queued' | 'pending' | 'running' | 'reaping'`),
  - `host` (`TEXT`), `boot_id` (`TEXT` nullable — Linux `/proc/sys/kernel/random/boot_id`), `pid` (`INTEGER`), `pid_start` (`TEXT` nullable), `unit` (`TEXT` nullable),
  - `priority` (`INTEGER` 0/1), `backfilled` (`INTEGER` 0/1), `light` (`INTEGER` 0/1 — declared-light eligibility), `parent_id` (`TEXT` nullable), `inherits_parent` (`INTEGER` 0/1),
  - `cpus` (`INTEGER >= 1`), `predicted_bytes` (`INTEGER >= 0`), `current_rss_bytes` (`INTEGER >= 0`),
  - `created_at` (`INTEGER`), `admitted_at` (`INTEGER` nullable), `refreshed_at` (`INTEGER`), `reap_started_at` (`INTEGER` nullable).

### 2. Two-phase crash / `SIGKILL` reaping and liveness refresh

- Inside `BEGIN IMMEDIATE`, `claimDead(now)` evaluates live rows before every admission check or probe:
  - `kind = 'agent' AND state = 'pending'`: delete directly when `Math.abs(now - created_at) >= PENDING_MS` (preserving backward-clock-step expiry).
  - `kind = 'command'` (`queued`, `running`, or `reaping`):
    - If `boot_id !== null` and differs from this host's current Linux `/proc/sys/kernel/random/boot_id`, delete the row directly inside the transaction (processes from an earlier boot cannot survive a reboot, and `background.slice` may not exist yet).
    - Otherwise, a `queued` or `running` row is dead when `!alive({ host, pid, start: pid_start })` or (`pid_start === null` and `now - refreshed_at >= 3 * REFRESH_MS`).
    - Dead `running` rows with a non-null `unit` (Linux systemd scope) transition to `state = 'reaping', reap_started_at = now` inside the transaction, keeping both `predicted_bytes` and `cpus` reserved while `stopScope(unit)` runs outside the write lock.
    - Dead rows without `unit` (or `queued` rows that never launched a scope) are deleted immediately inside the transaction.
  - Stale same-boot `reaping` rows (`now - reap_started_at > 15_000` ms, e.g., if a previous reaper was `SIGKILL`ed mid-teardown) are re-claimed (`reap_started_at = now`) for retry.
- Outside the SQLite lock, call `stopScope(unit)` (`packages/cli/src/sys/supervise.ts:313-346`) for each claimed row, then call `finishReap(id)` to delete it once teardown is confirmed. If both `unit` and its parent slice directory (`dirname(unit)`, e.g., `background.slice`) are absent (`ENOENT`), treat teardown as confirmed stopped and call `finishReap(id)` so a missing slice never wedges the gate; retain the row in `reaping` for retry (logging to stderr) only when processes are still found or teardown fails for another reason.
- When `pid_start === null` (macOS/Windows), refresh `refreshed_at` on a timer every `REFRESH_MS` (`20_000` ms) from **enqueue until release** (covering both `queued` and `running` states, matching `Line.take()` at `packages/cli/src/ci/gate.ts:189-190`), and clear the timer on release/cancellation so a queued waiter waiting longer than 60s never loses its row or FIFO place.

### 3. CPU reservations, `1x` budget, `QUEST_WORKERS`, and probe compatibility

- **CLI `--cpus <count>`:** Add `cpus` to `GATE_OPTIONS` (`packages/core/src/wrappers.ts:149-155`, so `GATE_VALUES` and `gateBoundary()` handle `--cpus <n>` / `--cpus=<n>` automatically) and `cpus: positiveInteger("cpus")` to `GATE_PARSERS` (`packages/cli/src/commands/gate.ts:6-9`), failing loudly on invalid/non-positive values (`UsageError` / exit 2).
- **Manifest `cpus`:** Add optional `cpus` to `SETUP_KEYS` (`packages/core/src/manifest.ts:285-309`, inherited by `TEST_KEYS` at line 310) and `ManifestTask` (`cpus: number | null`), validating positive safe integers in `readTask()`, and wire `task.cpus` through `packages/cli/src/ci/test.ts` into `gate()`.
- **Budget & weights:**
  - Replace `thisHost.slots = Math.max(1, Math.floor((2 * hostCpus()) / COMMAND_CPUS))` (`packages/cli/src/ci/gate.ts:302-305`) with `cpuBudget: Math.max(COMMAND_CPUS, hostCpus())` (`1 * hostCpus()`, clamped `>= COMMAND_CPUS = 4`).
  - Introduce `LIGHT_CPUS = 1`: when `--cpus` / `task.cpus` is omitted, only **declared-light** work (`quest test` `queued.quick` tasks — `phase = "fast"` without Cargo/`mbx` or small JS suites `<= SMALL_SUITE` without `mbx` — or commands with explicit `--memory` / `quest.toml` `memory` `<= LIGHT_MEMORY`) gets `LIGHT_CPUS = 1` (and `light = 1`); all other commands reserve `COMMAND_CPUS = 4` (`light = 0`). Explicit `--cpus` / `cpus` overrides both (and sets `light = 0` when `cpus > LIGHT_CPUS`).
  - **Solo deadlock escape:** When a command requests `cpus > host.cpuBudget`, clamp its effective CPU reservation to `host.cpuBudget` when running alone (`running === 0 && ahead === 0`, counting `reaping` rows as running) and emit a one-time warning on stderr; concurrent jobs still wait behind it while it holds the full budget.
- **Worker cap & probe compatibility (`packages/cli/src/ci/test.ts`, `probe.ts`, `admission.ts`, `fleet.ts`):**
  - Keep `hostProbeOutput` (`packages/cli/src/ci/probe.ts:13-41`) wire-compatible with `fleet.ts` (`packages/cli/src/pr/fleet.ts:220-257`). Populate `cpu.budget = host.cpuBudget`, `cpu.running`, `cpu.runningCpu = sum(running.cpus)`, `cpu.queued`, `cpu.queuedCpu = sum(queued.cpus)` from the ledger (summing actual per-lease `cpus` rather than `count * COMMAND_CPUS`), and `pendingCpu = Math.round(sum(pendingShare * COMMAND_CPUS))`.
  - Carry forward [Gate admit sustained backlog and settling throttle](/quest/m0/gate-admit-sustained-backlog.md)'s invariants atomically: `cpu.backlog = runningCpu + queuedCpu + pendingCpu >= budget || hasQueuedAtLeast(SETTLE_MS)` (atomic try-admit in `BEGIN IMMEDIATE` also eliminates `Line`'s transient `take()`→`admit()` queued window), and `reason: "load"` when `settlingActive && long >= sustained` (`avg60 >= 15%` on Linux or `load5 >= 1.5` on macOS) while keeping transient `<10s` `avg10 >= 40%` spike immunity when `avg60 < 15%`.
  - Keep Linux CPU PSI (`/proc/pressure/cpu`) + `SETTLE_MS` (10s) settling as reactive backstop and `CPUWeight=100` (`packages/cli/src/sys/supervise.ts:419`). Do **not** enforce Linux cgroup `CPUQuota`.
  - In `packages/cli/src/ci/test.ts:1483-1490` and `hostWorkers()` (`test.ts:1707-1718`), read running command leases from the ledger (accounting for `QUEST_GATE_LEASE` instead of `QUEST_GATE_ADMITTED`), and when a task declares `cpus` (and the caller did not explicitly set `QUEST_WORKERS`), cap its computed `QUEST_WORKERS` at `task.cpus` (`Math.min(share, task.cpus)`) so a `cpus = 4` task never spawns 128 workers on an idle 128-core host.

### 4. Memory reservations, manifest `[gate]`, and live scope RSS

- **Shared byte-size parser (`packages/core`):** Add a single strict byte-size parser used by both CLI `--memory` and `quest.toml` `memory`: accepts positive finite numbers with explicit units (`K`/`KiB`, `M`/`MiB`, `G`/`GiB`, `T`/`TiB` as powers of `1024`; `KB`/`MB`/`GB`/`TB` as powers of `1000`, e.g. `512M`, `4G`, `20G`, `20GiB`), failing loudly on bare numbers, zero/negative values, or unknown units (`UsageError` / manifest problem).
- **CLI `--memory <size>`:** Add `memory` to `GATE_OPTIONS` (`packages/core/src/wrappers.ts:149-155`) and `GATE_PARSERS` (`packages/cli/src/commands/gate.ts:6-9`).
- **Manifest `memory` and `[gate] require_memory = true`:**
  - Add top-level `[gate]` table to `loadQuestManifest()` (`packages/core/src/manifest.ts:499`: allowed root keys `["repo", "tests", "setup", "fmt", "land", "gate"]`; disallowed in included manifests; sibling to `[land]`/`[fmt]` so editing `[gate]` does not trigger `[repo]` full-repo invalidation in `redeclaredTasks()` at `manifest.ts:1372-1396`) with `require_memory: boolean` (default `false`).
  - Add optional `memory` to `SETUP_KEYS` (`manifest.ts:285-309`, inherited by `TEST_KEYS`) and `ManifestTask` (`memory: number | null`).
  - Fail-closed validation in `loadQuestManifest()` (enforced by `manifestProblems()` and `quest check`): when `[gate] require_memory = true`, report a problem for every `[tests.<name>]` with `phase = "main"` (including defaulted `phase` at `manifest.ts:972`) that omits `memory`.
  - Wire `task.memory` through `packages/cli/src/ci/test.ts`: explicit `task.memory` wins, else `LIGHT_MEMORY` for `queued.quick`, else default (`commandMemory(total)`, leaving a clean prediction hook for [Local tree-wide peak-memory profiler for quest gate](/quest/m0/gate-peak-memory-profiler.md)).
- **Solo memory floor & oversized clamping:**
  - Clamp any stored/held reservation at `effectiveMem = Math.min(requestedMemory, host.memory().total)` and emit a one-time stderr warning whenever `requestedMemory > host.memory().total`.
  - When a command is **alone** (`running === 0 && ahead === 0`, counting `reaping` rows as running), require only today's baseline floor `Math.min(effectiveMem, commandMemory(host.memory().total))` to be available on Linux (`idleFloor = true`; still honoring `memorySaturated()` and `linuxMemory()`'s 80%-swap/20%-available zero floor), while **holding the full `effectiveMem` reservation in the ledger** against any subsequent concurrent arrivals. This guarantees neither an oversized `20G` task on a 16 GiB Linux laptop (11 GiB free) nor a `20G` task on a 32 GiB desktop with 18 GiB free hangs forever when nothing else runs.
- **Live scope-RSS polling & lifetime reservations:**
  - Extend `CgroupMonitor` (`packages/cli/src/sys/supervise.ts:228-298`) to poll non-file-cache RSS plus swap (`max(0, memory.current - active_file - inactive_file) + memory.swap.current`) across the parent scope and all `<parent-stem>-*` nested sibling scopes (`scopeUnit` at `supervise.ts:176-181`), reporting updates on the running heartbeat (~5s) to update `leases.current_rss_bytes`.
  - Replace 60s `RAMP_MS` decay on running commands with lifetime residual reservations: each running (or `reaping`) command reserves `Math.max(0, predicted_bytes - current_rss_bytes)` (on platforms without readable cgroup scopes — macOS, Windows, non-systemd Linux — `current_rss_bytes` stays `0`, holding `predicted_bytes` conservatively across the command's lifetime while macOS `idleFloor = false` still lets a lone command start immediately). Keep `PENDING_MS` linear decay for `kind = 'agent'` pending leases.
  - Keep PR `#2893`'s reactive backstops unchanged: `memorySaturated()` (`gate.ts:515-519`), `linuxMemory()` 80% swap / 20% available floor (`gate.ts:331-345`), `cgroupMemory()` swap accounting (`gate.ts:390-415`), `failures.ts` exit-137 SIGKILL retry notice (`packages/cli/src/ci/failures.ts:116-117`), and macOS `readDarwinMemory()` / `darwinPressure()` / `idleFloor = false`.

### 5. Scheduling, bounded light backfill, priority, and lease handoff

- **Starvation-free bounded light backfill:** A queued non-priority command with `light = 1` (`predicted_bytes <= LIGHT_MEMORY && cpus <= LIGHT_CPUS`) may backfill ahead of queued heavy commands only when all hold:
  1. Fewer than `2` backfilled commands are currently running (`backfilled = 1`),
  2. The head-of-line waiter is not `priority = 1`,
  3. The head-of-line waiter would still not fit in both memory and CPUs even if all currently backfilled commands exited, comparing against its **effective** requirements:
     - `headCpus = Math.min(head.cpus, host.cpuBudget)`
     - `headMem = nonBackfilledRunningCount === 0 ? (!host.idleFloor ? 0 : Math.min(head.predicted_bytes, commandMemory(host.memory().total))) : Math.min(head.predicted_bytes, host.memory().total)`
     - Backfill is allowed only while `nonBackfilledFreeMem < headMem || nonBackfilledFreeCpus < headCpus` (so the moment all non-backfilled heavy jobs finish, backfill pauses immediately even for oversized `cpus = 12` on an 8-CPU host, `memory = "20G"` on a 16 GiB host, or a macOS host with `idleFloor = false`), and
  4. The host is not memory/CPU saturated and the light command itself fits in current free memory and free CPUs.
- **`QUEST_GATE_PRIORITY=1`:** Stored in `leases.priority`. Priority waiters order ahead of non-priority waiters (FIFO among priority waiters), pause light backfill while queued at head, bypass CPU budget caps and CPU pressure/settling checks, and wait only on memory pressure (`memorySaturated`) and available memory minus running residuals and earlier priority waiters (using the solo floor when `running === 0 && priorityAhead === 0`). Once running, a priority command's `cpus` and `predicted_bytes` count against normal host capacity.
- **Separate env vars (`QUEST_GATE_ADMIT_LEASE` and `QUEST_GATE_LEASE`):**
  - Add `--print-lease` to `quest admit` (`packages/cli/src/commands/admit.ts`, valid with default blocking `admit` and `--try`, conflicting with `--probe` and `--rank`): prints the claimed `agent-<uuid>` lease ID to stdout on exit `0` (prints nothing on exit `3`).
  - `QUEST_GATE_ADMIT_LEASE=<agent-id>`: on the first `quest gate`, atomically upgrade the row in place inside `BEGIN IMMEDIATE` **only** when `id = <agent-id> AND kind = 'agent' AND state = 'pending'`. Any second parallel `quest gate` (or one after expiry/completion or in another PID namespace) finds no matching pending agent row and creates a normal top-level command lease. (Updating `packages/cli/assets/AGENTS.md:68` and `packages/cli/assets/skills/yolo.md:9` to pass `--print-lease` / `QUEST_GATE_ADMIT_LEASE` is deferred to a post-release follow-up once fleet hosts upgrade past older `quest` binaries that reject `--print-lease` and after the required transcript audit / maintainer approval.)
  - `QUEST_GATE_LEASE=<cmd-id>`: set only by an enclosing `quest gate` for its child process (both env vars are already preserved by `SHELL_LIVE_PREFIXES = ["AWS_", "QUEST_GATE_", "MBX_"]` at `packages/cli/src/ci/task-cache.ts:943`). A nested `quest gate` looks up `id = <cmd-id> AND kind = 'command' AND state = 'running'`; if absent, it creates a normal top-level command lease. If present:
    - When no running child currently holds `inherits_parent = 1` for `<cmd-id>`, the child starts immediately with `inherits_parent = 1` (1-slot and saturated-host deadlock freedom) and extends the parent lease's effective `predicted_bytes = max(parent.predicted_bytes, child.predicted_bytes)` and effective `cpus = max(parent.cpus, child.cpus)` (without double-counting live RSS since parent + nested sibling scopes are summed together).
    - When another running child already holds `inherits_parent = 1`, the child acquires a fresh parallel lease (`inherits_parent = 0`) if capacity allows, or waits queued and automatically claims `inherits_parent = 1` once the prior inheriting child exits.
  - Remove `QUEST_GATE_ADMITTED` completely with zero shims:
    - Update `packages/cli/src/review/harness.ts:57` (`STRIPPED` regex -> `/^QUEST_GATE_(LEASE|ADMIT_LEASE|PRIORITY|SCOPE)$/`) and `packages/cli/test/harness.test.ts:18` so review agents never inherit gate leases.
    - Update `packages/test-support/src/preload.ts:35` (delete `QUEST_GATE_ADMITTED`, `QUEST_GATE_LEASE`, and `QUEST_GATE_ADMIT_LEASE`) and `scripts/release/gate-check.sh:10` (`unset QUEST_GATE_LEASE QUEST_GATE_ADMIT_LEASE`).
    - Because `packages/test-support` imports no other packages, add a shared `admittedEnv(stateDir)` helper in `packages/cli/test/gate-shared.ts` that seeds a live running parent lease row in the test's isolated `XDG_STATE_HOME` ledger (registering `closeSqliteCaches()` on teardown) and returns `QUEST_GATE_LEASE=<parent-id>`, and use it across every suite that calls the real `gate()` or spawns `quest gate` (`gate.test.ts`, `gate-signals.test.ts`, `test-admission.test.ts`, and direct-gate subprocess tests in `test.test.ts`; `test-shared.ts`'s `runIn()` already defaults to `openGate`) so no suite ever stalls on real host `background.slice` memory on a loaded fleet host.

### 6. Delete `Line` cleanly, migrate tests, CLI help, and docs

- Delete `Line` and `Ticket` from `packages/cli/src/ci/gate.ts`, and delete `packages/cli/src/ci/test.ts`'s ad-hoc in-process `holder`/`heir`/`inherit` handoff (`test.ts:1185-1187, 1451-1506`) in favor of ledger-backed `QUEST_GATE_LEASE` inheritance.
- Migrate all 5 `Line` test files (`packages/cli/test/gate.test.ts`, `gate-line.test.ts`, `gate-shared.ts`, `admission.test.ts`, `test-admission.test.ts`) plus `QUEST_GATE_ADMITTED` references in `packages/cli/test/gate-signals.test.ts` and `packages/cli/test/test.test.ts`.
- Update CLI help descriptions in `packages/cli/src/commands/gate.ts:18-29` (removing "with nothing to configure" and updating nested-gate parallel queuing, `--cpus`, and `--memory`) and `packages/cli/src/commands/admit.ts:14-25` (documenting `--print-lease`), update `docs/gate.md` and `docs/ci.md` (`[gate] require_memory`, task `cpus` and `memory`), and refresh `docs/llms.txt` as verified by `scripts/docs.test.ts`.
- Once merged, file follow-up issues:
  - In `kixel-ai/rattle2` and `kixel-ai/rind`: declare explicit `cpus` and `memory` (and `[gate] require_memory = true`) on heavy proof/build tasks.
  - In `kixel-ai/quest`: adopt `quest admit --try --print-lease` + `QUEST_GATE_ADMIT_LEASE` in `packages/cli/assets/AGENTS.md:68` and `packages/cli/assets/skills/yolo.md:9` after a release containing `--print-lease` rolls out across hosts and a transcript audit is approved.

### Verification

- Deterministic unit + discrete-event simulation tests covering:
  - Mixed light (`1` CPU / `<= LIGHT_MEMORY`) and heavy (`12` CPU / `20 GiB`) workloads on both 128-core and 24/32-core host profiles, asserting zero CPU/memory oversubscription, bounded light-task latency, and zero heavy-waiter starvation under a continuous light-task stream (including oversized `cpus = 12` on an 8-CPU host, oversized `memory = "20G"` on a 16 GiB host, and macOS `idleFloor = false` with available memory below the heavy head's reservation).
  - Solo memory admission floor: a `20G` task starts immediately when alone on both a 16 GiB host with 11 GiB available (with one-time stderr warning) and a 32 GiB desktop with 18 GiB available, while holding its reservation against a second concurrent command; same solo escape for `--cpus > cpuBudget`.
  - `QUEST_WORKERS` cap: a task declaring `cpus = 4` receives `QUEST_WORKERS <= 4` even on an idle 128-core host unless `QUEST_WORKERS` is explicitly set in the caller's environment.
  - Sustained CPU PSI + settling-dip admission, transient `<10s` spike immunity, and `QUEST_GATE_PRIORITY=1` ordering/backfill pause.
  - Real `SIGKILL` worker + two-phase `reaping` (reservation held until `stopScope` succeeds; stale `>15s` `reaping` retry), post-reboot (`boot_id` mismatch) and missing `background.slice` (`ENOENT`) reap clearance without wedging, corrupt DB quarantine, queued-and-running heartbeat refresh over `> 60s` (`> 3 * REFRESH_MS`) when `pid_start === null` (plus dead-waiter expiry), and `closeSqliteCaches()` cleanup.
  - 1-slot saturated-host nested `quest test` fan-out (`QUEST_GATE_LEASE` inheritance, parent memory/CPU max-extension, zero deadlocks) and `QUEST_GATE_ADMIT_LEASE` single in-place upgrade vs second parallel top-level lease.
  - Fail-loud validation for `--cpus`, `--memory`, and `[gate] require_memory = true` in `packages/cli/test/manifest.test.ts`, plus `scripts/docs.test.ts` CLI help/schema checks.
- Run `just check` and `just test`, plus native verification on macOS (`vm_stat` / `idleFloor = false` / queued+running heartbeat refresh) and Windows (SQLite handle cleanup via `closeSqliteCaches()` and `gate-check` / `test-admission` tests) via CI/native host runners before landing.

## Required

- [Gate admit sustained backlog and settling throttle](/quest/m0/gate-admit-sustained-backlog.md) - avoids racing ahead of the urgent Line-based admit fix and carries its backlog/settling invariants and regression suite into the lease ledger

## Closes

- [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934) - resolves multi-threaded CPU oversubscription via per-command CPU reservations and 1x CPU budget

## Related

- [kixel-ai/quest#2886](https://github.com/kixel-ai/quest/issues/2886) - slow-ramping memory OOM cascade that motivated the adopted SQLite lease ledger spike (already closed)
- [kixel-ai/quest#2884](https://github.com/kixel-ai/quest/issues/2884) - single-job thread oversubscription and burst dispatch saturation (already closed)
- [SQLite lease ledger and peak-memory profiler spike](/docs/spikes/gate-lease-and-memory-profiler.md) - adopted design and empirical replay
