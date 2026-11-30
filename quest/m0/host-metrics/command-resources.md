# [M] Unwrap command wrappers and capture opted-in per-command RAM, wait reasons, I/O, PSI, and admission waits

## Goal

Fix command attribution so records report real programs instead of opaque wrappers (`nix develop`, `bash`, `just`, `quest gate`), and when `hostMetrics` is opted in, capture per-command CPU split, peak RAM/swap/OOM, cgroup I/O, PSI stalls, exit status, gate wait reasons, validated `quest run` task/crate and `justfile` recipe names, and pre-launch `quest agent admit` waits across both agent and non-agent runs in `$XDG_STATE_HOME/quest/host-runs/`, keeping `POST /records` wire-compatible and keeping nested task work inside any enclosing gate's resource accounting.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ unwrap wrappers while keeping arguments and secrets off the wire, capture the full per-command resource set across agent and non-agent runs strictly behind the host-wide `hostMetrics` opt-in, and route all new command resource fields through `POST /host-metrics` (never emitting unknown fields on `POST /records` before a compatible server parser deploys). Dropped 5-second `/proc/<pid>/stat` `topPrograms` tick sampling because it misses sub-5s compiler processes (`rustc`, `cc`, `ld`) and risks leaking input-derived process names.

Why command attribution failed in practice: `src/core/command.ts` stopped at `nix develop` (dropping `-c`/`--command ...`), only unwrapped `bash -c` when `-c` was `argv[1]` (missing `bash -eo pipefail -c ...` that `quest run` itself spawns), dropped `just` recipe names not in the fixed `VERBS` set, and never carried `quest run` task/crate identity.

Implementation guidance (agent's choices, revisit if needed):

- **Wrapper unwrapping (`src/core/command.ts`):**
  - Unwrap `nix develop ... (-c|--command) <cmd...>`, `nix shell ... (-c|--command) <cmd...>`, `nix-shell ... --run <script>`, `sh|bash|zsh|dash <flags...> -c <script>` (handling combined flags like `-lc`, `-eo pipefail -c`), `quest gate [--] <cmd...>`, and `quest worktree run <id> -- <cmd...>`, passing the unwrapped command through the existing `runs` + fixed `VERBS` sanitizer so `isCommandName` stays unchanged and no inline arguments or secrets can ever leak.
  - Keep `POST /records` (`GatedRun` and `ShellGroup` in `src/core/record.ts`) strictly wire-compatible with the currently deployed Worker. (Adding `ShellGroup.groupId` and opted-in `ShellCall.exit` happens in `server-views` alongside the Worker parser.)
- **Opted-in per-command resource capture (`src/cli/supervise.ts`, `src/cli/gate.ts`, `src/cli/run.ts`, `src/cli/admission.ts`):**
  - Gate ALL new resource collection and persistence on `hostMetricsEnabled(env) === true` (`XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `HOME` are already carried into keyed Nix task gates in `src/cli/run.ts:350,368,370`, so scratch-dir test isolation works automatically). When `hostMetrics` is `false`, `quest gate`, `quest run`, and `quest agent admit` record none of these fields and write nothing to `host-runs/`.
  - On Linux, when `hostMetrics` is `true` on an outermost gate, read from the gate scope's cgroup (while the existing `HOLD` descriptor keeps the cgroup alive):
    - `cpu.stat`: `usage_usec`, `user_usec`, `system_usec`, `throttled_usec` -> ms,
    - `memory.peak`, `memory.swap.peak`, `memory.events` (`oom_kill`, `high`),
    - `io.stat`: summed `rbytes`, `wbytes`, `rios`, `wios`,
    - `cpu.pressure`, `memory.pressure`, `io.pressure`: cumulative `total` microseconds -> ms.
  - On macOS/Windows, populate best-effort CPU and peak memory where available (child `rusage` on macOS; Windows Job Object `BasicAccountingInformation` + `PeakJobMemoryUsed` from `src/cli/job.ts`), leaving Linux-only fields (`io*`, `psi*`, `oomKills`, `memHighEvents`) `null`.
  - Capture `admit()`'s first/dominant wait reason (`"load" | "memory" | "queue" | null`) in `quest gate`.
  - Pass `QUEST_RUN_TASK` (beside existing `QUEST_CRATE`) from `quest run` into `quest gate`.
  - For `just <word>` invocations, parse recipe headers from the working directory's `justfile` (without executing `just`): if `<word>` matches a declared recipe and passes the `PROGRAM` identifier regex, record it in a separate `recipe` field (never widening `isCommandName`'s fixed `VERBS` list); otherwise `recipe` is `null`.
  - Append one sanitized JSONL `HostGateRun` record to `$XDG_STATE_HOME/quest/host-runs/YYYY-MM-DD.jsonl` (mode `0600`, 90-day retention) for **every** outermost `quest gate` run (both agent and non-agent) when `hostMetrics` is `true`, containing: `kind: "gate"`, `context` (`"agent" | "ci" | "land" | "manual"`), optional `harness` and `session` (so server rollups can join agent gate runs to sessions/PRs without touching `POST /records`), `repository` (origin `owner/repo` when in a git checkout, else `null`), `command` (unwrapped `isCommandName`), `recipe` (`PROGRAM`-validated or `null`), `task` / `crate` (from `quest run`, validated safe names or `null`), `start`, `admitted`, `end`, `waitReason`, `exit`, `cancelled`, `cpuMs`, `cpuUserMs`, `cpuSystemMs`, `cpuThrottledMs`, `peakMemBytes`, `peakSwapBytes`, `oomKills`, `memHighEvents`, `ioReadBytes`, `ioWriteBytes`, `ioReadOps`, `ioWriteOps`, `psiCpuMs`, `psiMemMs`, `psiIoMs`.
  - In `src/cli/admission.ts`, when `hostMetrics` is `true` and `admit` waits for room, append a host event (`kind: "agent-admit"`, `start`, `end`, `waitReason`, optional caller `harness`/`session`) to `$XDG_STATE_HOME/quest/host-runs/YYYY-MM-DD.jsonl` without requiring a session ID (since pre-launch admission happens before the new session starts, or from a terminal with no session env).
  - Expose an internal per-unit metrics handoff (`--metrics-out <path>` on `quest gate`, never touching `QUEST_GATE_RECORD`), passed only when invoking a matching `quest` executable (never passed to an older `quest` resolved from `PATH`):
    - When `quest gate` is outermost (normal `quest run` execution), write the scope's measured `{ cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes }` to `--metrics-out` on supported platforms (skipping cleanly on Windows or unsupported setups, leaving unavailable fields `null`).
    - When `quest gate` is nested inside an enclosing admitted command (`QUEST_GATE_ADMITTED=1`), **never** move the unit into a sibling systemd scope outside the outer gate's cgroup (which would hide its CPU and peak RAM from the outer gate's admission and accounting); keep the unit inside the outer gate's cgroup hierarchy and either record best-effort child `rusage` (leaving cgroup-only fields `null`) or leave per-unit readings `null` where child accounting is unavailable.

Tests: `commandName`/`argvName` unwrap `nix develop -c`, `nix shell --command`, `bash -eo pipefail -c`, `quest gate`, and `quest worktree run` while still passing `isCommandName` and stripping secrets/arguments; `justfile` recipe extraction matches declared recipes and rejects non-recipe words; Linux cgroup readers parse fixture `cpu.stat`, `memory.peak`, `memory.events`, `io.stat`, and `*.pressure` files; `quest gate` and `quest agent admit` write `host-runs/` records (including terminal pre-launch waits with no session ID) when `hostMetrics` is `true` and write nothing when `false`; `POST /records` payloads stay 100% unchanged; nested `--metrics-out` stays inside the outer gate's cgroup without overwriting `QUEST_GATE_RECORD` and degrades cleanly on Windows.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - checks host-wide `hostMetrics` opt-in before collecting or logging command resource metrics
