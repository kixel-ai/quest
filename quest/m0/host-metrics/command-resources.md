# [M] Unwrap command wrappers and capture per-command RAM, wait reasons, I/O, PSI, and non-agent gate runs

## Goal

Fix command attribution so records report real programs, `quest.toml` tasks/crates, `just` recipes, and leaf binaries instead of opaque wrappers (`nix develop`, `bash`, `just`), extend `GatedRun` and `ShellGroup` to capture peak RAM, swap, OOMs, CPU user/system/throttled time, cgroup I/O, PSI stalls, exit status, and gate/agent-admit wait reasons without double-counting overlapping cgroups, and (when `hostMetrics` is opted in) log non-agent `quest gate` runs so CI, land fixers, and interactive builds are measured too.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ unwrap wrappers and attribute real commands/leaf tools while keeping arguments and secrets off the host, capture the full per-command resource set (CPU split, RAM/swap/OOM, wait reasons, I/O, PSI, exit), and measure non-agent gate runs under the `hostMetrics` opt-in.

Why command attribution failed in practice: `src/core/command.ts` stopped at `nix develop` (dropping `-c`/`--command ...`), only unwrapped `bash -c` when `-c` was `argv[1]` (missing `bash -eo pipefail -c ...` that `quest run` itself spawns), dropped `just` recipe names not in the small `VERBS` set, and never carried `quest run` task/crate identity or cgroup leaf binary names.

Implementation guidance (agent's choices, revisit if needed):

- **Wrapper unwrapping (`src/core/command.ts`, `src/cli/run.ts`, `src/cli/gate.ts`):**
  - Unwrap `nix develop ... (-c|--command) <cmd...>`, `nix shell ... (-c|--command) <cmd...>`, `nix-shell ... --run <script>`, `sh|bash|zsh|dash <flags...> -c <script>` (handling combined flags like `-lc`, `-euo pipefail -c`), `quest gate [--] <cmd...>`, and `quest worktree run <id> -- <cmd...>`, running the unwrapped command through the existing `runs` + `VERBS` sanitizer so no inline arguments or secrets can ever leak.
  - For `just <recipe>`, recognize recipe names declared in the working directory's `justfile` (safe plain identifiers matching `PROGRAM`, read without executing `just`) so `just check-rust` stays `just check-rust` instead of collapsing to `just`, while still refusing arbitrary non-recipe words.
  - Pass `QUEST_RUN_TASK` (and existing `QUEST_CRATE`) from `quest run` into `quest gate` and record optional `task` / `crate` fields on `GatedRun` (validated as safe names), so `quest run` executions show directly by task/crate.
- **Per-command resources (`src/core/record.ts`, `src/cli/supervise.ts`, `src/cli/gate.ts`, `src/cli/waits.ts`):**
  - Extend `GatedRun` with optional additive fields (preserving backwards parsing of older records): `waitReason: "load" | "memory" | "queue" | null`, `cpuUserMs`, `cpuSystemMs`, `cpuThrottledMs`, `peakMemBytes`, `peakSwapBytes`, `oomKills`, `memHighEvents`, `ioReadBytes`, `ioWriteBytes`, `ioReadOps`, `ioWriteOps`, `psiCpuMs`, `psiMemMs`, `psiIoMs`, `exit`, `cancelled`, `task`, `crate`, and `topPrograms` (bounded map of up to 8 leaf binary `comm` names to sampled CPU ms inside the scope, e.g. `rustc`, `mold`, `bun`, `cargo-nextest`, which never contain command arguments).
  - On Linux, read `cpu.stat` (`usage_usec`, `user_usec`, `system_usec`, `throttled_usec`), `memory.peak`, `memory.swap.peak`, `memory.events` (`oom_kill`, `high`), `io.stat` (summed `rbytes`/`wbytes`/`rios`/`wios`), and `cpu.pressure`/`memory.pressure`/`io.pressure` (`total` microseconds) while the cgroup holder (`HOLD`) still pins the scope. During `measure()`'s 5s ticks, accumulate per-`comm` CPU ticks from `/proc/<pid>/stat` + `/proc/<pid>/comm` for scope members (best-effort, ignoring exited PIDs).
  - On macOS/Windows, populate best-effort CPU and peak memory where available (child `rusage` on macOS; Windows Job Object `BasicAccountingInformation` + `PeakJobMemoryUsed` from `src/cli/job.ts`).
  - Record `admit()`'s first/dominant wait reason (`"load" | "memory" | "queue"`) in `quest gate` and log `agent-admit` waits (with `waitReason`) in `src/cli/admission.ts` via `logWait`.
- **Fix `shell[]` double-counting and add exit/memory (`src/cli/calls.ts`, `src/cli/hooks.ts`, `src/core/record.ts`):**
  - Give each `ShellGroup` a deterministic `groupId` (hash of cgroup path + group start) or charge `cpu` once to the owning session while marking sibling records `shared: true` with `cpu: null` so downstream sums never double-count overlapping parent/sub-agent calls.
  - Record shell call exit status (where hooks report it) and cgroup `memory.peak` when readable.
- **Non-agent gate log (`src/cli/gate.ts`):**
  - When `telemetryConfig().hostMetrics` is `true` and `envSessions()` is empty, append the same sanitized `GatedRun` record plus `context` (`"ci"` when `CI` is set, `"land"` inside a land watcher/fixer, else `"manual"`) and `repository` (origin `owner/repo` when in a git checkout, else `null`) to `$XDG_STATE_HOME/quest/host-runs/YYYY-MM-DD.jsonl` (mode `0600`, 90-day retention). When `hostMetrics` is `false`, write nothing outside agent session waits.

Tests: `commandName`/`argvName` unwrap `nix develop -c`, `nix shell --command`, `bash -eo pipefail -c`, `quest gate`, and `justfile` recipes while still stripping secrets/arguments; `GatedRun` parses with and without the new optional fields; Linux cgroup readers parse fixture `cpu.stat`, `memory.peak`, `memory.events`, `io.stat`, and `*.pressure` files; overlapping `shell[]` groups never double-count CPU; `quest agent admit` logs `agent-admit` wait reasons; non-agent gate runs log to `host-runs/` only when `hostMetrics` is opted in.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - checks `hostMetrics` opt-in before writing non-agent host gate logs
