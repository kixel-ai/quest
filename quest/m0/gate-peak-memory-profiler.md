# [S] Local tree-wide peak-memory profiler for quest gate

## Goal

Record tree-wide peak non-file-cache memory per repository and task/command into a per-host `memory_profiles` SQLite table so undeclared heavy commands automatically reserve their learned rolling `p90` peak (`min(sliceCap, ceil(p90 * 1.1))`, floored at `commandMemory(total)`) while explicit `--memory` and `quest.toml` `memory` declarations always take precedence.

Non-goals: uploading or sharing `memory_profiles` across hosts (local per-host SQLite only); using single-process `ru_maxrss` on macOS; changing explicit `--cpus` / `--memory` CLI or `quest.toml` syntax; letting learned memory profiles lower `cpus` or grant light-backfill eligibility.

## Plan

Decided 2026-12-29 (maintainer, `/quest-import` of [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934) adopting [SQLite lease ledger and peak-memory profiler spike](/docs/spikes/gate-lease-and-memory-profiler.md)):

- ✅ Plan `#2901`'s companion `[S]` local tree-wide peak-memory profiler (`memory_profiles`, rolling 20-sample `p90`) alongside the lease ledger quest so the adopted spike is tracked end-to-end (alternatives: defer profiling until after the lease ledger lands).

### 1. Tree-wide peak memory collection across platforms

- **Linux (`packages/cli/src/sys/supervise.ts:228-298`):** Track the running maximum of the **exact same non-file-cache RSS plus swap metric** that [SQLite WAL gate lease ledger with CPU and memory reservations](/quest/m0/gate-sqlite-lease-ledger.md) polls into `leases.current_rss_bytes` — `max(0, memory.current - active_file - inactive_file) + memory.swap.current`, summed concurrently across the parent systemd scope and all `<parent-stem>-*` nested sibling scopes (`peakRssBytes` in `SuperviseMetrics`). Using this metric rather than raw cgroup `memory.peak` (which includes reclaimable page cache and excludes swap) keeps learned peaks in the same unit as `current_rss_bytes` and `cgroupMemory()`, preventing I/O-heavy builds with large page cache from holding phantom residuals and capturing swap spillover, while retaining the running maximum across polls so `systemd-run --scope --collect` teardown on normal exit never loses peak readings. (Keep existing `memory.peak` as `peakMemBytes` for `host-runs` telemetry.)
- **Windows (`packages/cli/src/ci/job.ts:23-83`, `packages/cli/src/sys/supervise.ts:491-525`):** Extend the Windows Job Object stub (`STUB` in `packages/cli/src/ci/job.ts`) to bind `QueryInformationJobObject` from `kernel32.dll` via `bun:ffi`. After the child exits and before the stub exits (while the job handle is still open), query `JobObjectExtendedLimitInformation` (class `9`, 144-byte `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` struct; `PeakJobMemoryUsed` at byte offset `136` / `BigUint64Array` index `17` on 64-bit Windows) and pass the observed bytes back to `supervise.ts`'s `job()` (e.g., via a temporary metrics file path in `QUEST_GATE_JOB` so child stdout/stderr stays untouched) into `onMetrics({ cpuMs: null, peakMemBytes: null, peakRssBytes })`. Treat query failures as best-effort (`peakRssBytes: null`) so profiler errors never alter a gated command's exit status.
- **macOS and non-scoped Linux:** Do **not** read single-process `ru_maxrss` (`getrusage`) on macOS, because it reports only the largest individual process rather than a parallel process tree (e.g., concurrent `rustc` workers) and would systematically under-predict. Leave `peakRssBytes: null` and skip `memory_profiles` writes when neither Linux cgroup scope RSS nor Windows `PeakJobMemoryUsed` is available, falling back to explicit declarations and `COMMAND_MEMORY` / `LIGHT_MEMORY`.

### 2. Per-host `memory_profiles` persistence and shared repository identity

- Store `memory_profiles` in a dedicated per-host SQLite database `profiles-v1-<host>.sqlite` under `gateDirectory([], env)` (**without** the `-pid<ns>` suffix, WAL mode, `busy_timeout = 5000`, registered in `openSqliteCaches` in `packages/cli/src/sys/sqlite-caches.ts:2-7` and with the same corrupt-DB quarantine as the lease ledger). Keeping profiles out of the PID-namespace-isolated `gate-v1-<host>-pid<ns>.sqlite` file lets sandboxed agents running in ephemeral PID namespaces share warm host profiles immediately and avoids write-lock contention with lease transactions.
- Key profiles by `(repo_key, command_key)`:
  - `repo_key`: shared repository identity across sibling worktrees — **never** the per-worktree checkout path, so freshly created agent worktrees inherit warm peaks immediately. Resolve canonically via `repository(cwd)` (`owner/repo` from `origin`, `packages/cli/src/telemetry/host-runs.ts:21-38`) or normalized `realpath(git rev-parse --path-format=absolute --git-common-dir)` for local/origin-less Git repositories, falling back to resolved `cwd` only outside Git checkouts.
  - `command_key`: pass an explicit `profileKey?: string` directly from `quest test` (`packages/cli/src/ci/test.ts`) into `gate()`'s `GateOptions` — independent of `hostMetricsConsent` (never reading `QUEST_RUN_TASK` from `env`, which is omitted without telemetry consent at `test.ts:569, 1145` and leaks to nested commands): `task:<task.name>` for non-workspace tasks and multi-unit batches, and `task:<task.name>:<unit.member.name>` for single-unit workspace batches. For standalone `quest gate <cmd>` (`profileKey` omitted), hash the unwrapped command argv (`SHA-256`, matching `packages/cli/src/ci/failures.ts:91-94` so CLI arguments that may contain secrets are never stored in plaintext). Skip profile writes for nested standalone gates (`nested && !options.run`) whose work is already measured inside their enclosing scope's monitor and must never pollute an enclosing `quest test` task's profile.
- Maintain a rolling window of the most recent **20** positive `peakRssBytes` samples per `(repo_key, command_key)` (FIFO eviction once length exceeds 20), storing `samples_json`, nearest-rank `p90_bytes` (`sorted[Math.ceil(0.9 * n) - 1]`), `sample_count`, and `updated_at`.
- Record observed `peakRssBytes > 0` for runs not aborted by external cancellation when the command exits `0`, exits `137` (OOM/SIGKILL), or exits non-zero with `peakRssBytes` above its unprofiled baseline (`commandMemory(total)` for non-light commands, `LIGHT_MEMORY` for declared-light tasks — capturing builds where a `rustc` or linker child was OOM-killed and Cargo exited `101` after ramping past baseline, while ignoring quick low-memory compile/usage failures). Never let a profile write error fail a gated command.

### 3. Hybrid reservation hook and docs

- Wire hybrid memory prediction into `packages/cli/src/ci/gate.ts` / `lease-ledger.ts`:
  1. Explicit `--memory <size>` or `quest.toml` `memory = "<size>"` always takes precedence over learned profiles.
  2. Otherwise, when `memory_profiles` has `sample_count >= 1` for `(repo_key, command_key)`, compute `learned = Math.min(sliceCap, Math.ceil(p90 * 1.1))` (where `sliceCap` is `host.memory().total`, already bounded by Linux cgroup `memory.high` / `memory.max`), and floor it at the command's unprofiled baseline:
     - For undeclared non-light commands: `Math.max(commandMemory(host.memory().total), learned)` (so cheap no-op rebuilds or low-memory runs can never drop an undeclared build below today's `commandMemory(total)` floor).
     - For declared-light tasks without explicit `memory`: `Math.max(LIGHT_MEMORY, learned)` (so if an unmarked light task unexpectedly grows past `LIGHT_MEMORY`, it stops backfilling and reserves its learned peak).
  3. Otherwise, fall back to `LIGHT_MEMORY` (for declared-light tasks) or `commandMemory(host.memory().total)`.
- Keep solo admission deadlock-free via the ledger quest's solo memory floor (`running === 0 && ahead === 0` requires only `min(effectiveMem, commandMemory(total))` available while holding the full learned reservation against concurrent arrivals).
- A learned `p90` memory profile **never** lowers `cpus` to `LIGHT_CPUS` and **never** grants light-backfill eligibility: only explicitly declared-light work (`phase = "fast"` / `quick`, or explicit `--memory` / `memory` `<= LIGHT_MEMORY`) receives `LIGHT_CPUS = 1` and backfill eligibility.
- Update `docs/gate.md` to document local peak-memory profiling (`profiles-v1-<host>.sqlite`), explicit declaration precedence, baseline flooring, sibling-worktree and PID-namespace sharing, macOS skip behavior, and Windows Job Object peak capture.

### Verification

- Unit and integration tests in `packages/cli/test/` covering:
  - Cold-vs-warm learning across two sibling Git worktrees sharing the same `--git-common-dir` (worktree B immediately reserves `max(commandMemory(total), min(sliceCap, ceil(p90 * 1.1)))` from worktree A's recorded sample) and across distinct PID namespaces reading the shared per-host `profiles-v1-<host>.sqlite`.
  - Exit-code filtering and baseline flooring: quick low-memory non-zero failures (e.g., exit `101` at 200 MiB) are not recorded; exit `0`, exit `137`, and above-baseline non-zero exits (e.g., Cargo exit `101` at 17 GiB after a `rustc` child is OOM-killed) are recorded; 20 no-op rebuilds at 200 MiB still reserve at least `commandMemory(total)` (`4 GiB` on a 64 GiB host).
  - Non-light CPU protection: an undeclared multi-threaded command peaking at 700 MiB keeps `cpus = COMMAND_CPUS (4)`, `predicted_bytes >= commandMemory(total)`, and `light = 0` (no backfill); a declared-light task without explicit `memory` whose learned peak exceeds `LIGHT_MEMORY` loses light-backfill eligibility.
  - Linux non-file-cache + swap peak metric: a scope with 3 GiB anonymous memory, 25 GiB page cache, and 1 GiB swap records `4 GiB` (not `28 GiB`).
  - Explicit `GateOptions.profileKey`: per-crate workspace task profiles remain distinct when `hostMetricsConsent` is disabled, and a nested `quest gate -- eslint .` inside a `quest test` task never writes to the enclosing task's profile.
  - Explicit `--memory` / `quest.toml` `memory` overriding both lower and higher learned `p90` values, rolling 20-sample FIFO eviction and nearest-rank `p90` (`sample_count = 1`, `20`, `21+`), `sliceCap` clamping, non-regressing macOS / non-scoped skip behavior (`peakRssBytes: null`), and secret-safe hashed standalone `command_key`.
- Run `just check` and `just test`, plus native Windows verification of Job Object `PeakJobMemoryUsed` capture (`packages/cli/src/ci/job.ts`) on a Windows runner before landing.

## Required

- [SQLite WAL gate lease ledger with CPU and memory reservations](/quest/m0/gate-sqlite-lease-ledger.md) - provides the SQLite gate lease ledger, live non-file-cache scope-RSS monitor, and reservation hook

## Related

- [kixel-ai/quest#2886](https://github.com/kixel-ai/quest/issues/2886) - slow-ramping memory OOM cascade solved by hybrid explicit + learned peak reservations (already closed)
- [kixel-ai/quest#2934](https://github.com/kixel-ai/quest/issues/2934) - parent gate capacity and CPU/memory admission tracking issue
- [SQLite lease ledger and peak-memory profiler spike](/docs/spikes/gate-lease-and-memory-profiler.md) - adopted peak-memory profiler benchmark and platform notes
