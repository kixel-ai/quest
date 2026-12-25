# [M] Schedule quest test gate admission in-process with dynamic worker budgets and shell-env reuse

## Goal

Eliminate the ~40–50 s of artificial scheduling starvation, per-task subprocess overhead, worker oversubscription, and uncached `nix develop` cold starts in `quest test` so full uncached `just test --all` stops starving tiny packages (`quest-github`, `quest-core`, `test-scripts`, `lifecycle-js`) behind 4 GiB ramp reservations and thrashing all host CPUs across parallel `bun test --parallel` runs — speeding up both `kixel-ai/quest` and every downstream repository using `quest.toml`.

Non-goals: weakening host-wide OOM protection in `packages/cli/src/ci/gate.ts`, relaxing cross-process fairness between concurrent agents on the same host, or compromising task-cache digest determinism across dev shells.

## Plan

Decided 2026-12-25 (maintainer authorization, inner-loop audit): ✅ fix gate admission, worker budgeting, and dev-shell reuse structurally inside `quest test` and `quest gate` rather than papering over slowness with ad-hoc per-repo flags (rejected: disabling `quest gate` inside `quest test`; hardcoding low `--parallel` caps in every package script; skipping dev-shell verification).

Measured baseline on a 32-core Linux host (30.2 GiB RAM / 19.3 GiB available):
- Uncached `just test --all` takes 70.9 s because `packages/cli/src/ci/test.ts:1293` spawns all 15 tasks as concurrent `bun packages/cli/src/bin.ts gate ...` child processes simultaneously (~159 ms CLI cold startup each). All 15 tickets enter `Line` at once, where `blocked()` (`packages/cli/src/ci/gate.ts:310-325`) reserves `COMMAND_MEMORY` (4 GiB) × `(1 + waiting + growing)` over `RAMP_MS` (60 s), admitting only ~4 tasks while starving 200 ms–2 s packages (`quest-github` 216 ms alone -> 11.9 s; `quest-core` 732 ms -> 5.0 s; `test-scripts` 2.5 s -> 28.7 s; `lifecycle-js` 1.2 s -> 11.0 s).
- Meanwhile, the 4 admitted tasks each launch unbounded `bun test --parallel` (`32 + 16 + 4 + 3` workers plus ClickHouse servers), thrashing CPU cores and driving per-test wall time 2x–3x higher.
- Uncached `just check --all` (`--no-cache`) and `cache = false` tasks such as `server-skew` pay ~3.3 s of `nix path-info` + `nix derivation show` + `nix develop` because `inDevShell()` (`packages/cli/src/ci/test.ts:449-466`) demands exact variable equality with `devShells.<name>`, returning `false` inside `devShells.default` (a strict superset), and `captureShell()` skips `cachedShellEnvironment()` when `fingerprint.has(task.name)` is `false`.

Implementation:

- **In-process gate admission inside `quest test` (`packages/cli/src/ci/test.ts`, `packages/cli/src/ci/gate.ts`)**:
  - Admit and supervise each batch directly inside `quest test` using `Line`, `admit()`, and `supervise()` from `packages/cli/src/ci/gate.ts` / `packages/cli/src/sys/supervise.ts` instead of spawning a separate `bun packages/cli/src/bin.ts gate ...` wrapper process per task. Keep `QUEST_GATE_ADMITTED=1`, host-wide `Line` ticket fairness with other agents, systemd user scope ownership, signal forwarding, and host-run telemetry identical.
  - Only take a `Line` ticket when a batch is ready to run up to the runner's active concurrency window (never dumping 15 pending tickets into `Line` at once so `1 + waiting + growing` inflates memory reservations for tasks behind the frontier).
  - Give lightweight tasks (`phase = "fast"` or small pure-JS packages without heavy build/server footprints) a lighter memory reservation or allow batching fast pure-JS workspace units under a single admitted slot instead of charging a full 4 GiB × 60 s ramp per 200 ms check or unit package. Preserve the full 4 GiB ramp for heavy builds, Nix derivations, ClickHouse suites, and external `quest gate` callers.
- **Dynamic `QUEST_WORKERS` budget across admitted slots (`packages/cli/src/ci/test.ts`, `scripts/test.ts`, `packages/*/package.json`)**:
  - Have `quest test` compute a per-task worker budget (`QUEST_WORKERS`) from host parallelism divided across concurrently admitted tasks (bounded below by 1 and expanding when fewer tasks are running) and export it in each task's carried environment (`CARRIED_VARIABLES` — never keyed into task-cache digests, since worker count changes wall time, not outputs).
  - Honor `QUEST_WORKERS` in `scripts/test.ts` (falling back to existing defaults when unset, with explicit `--parallel=<n>` CLI arguments still winning) and in `packages/{core,github,protocol,cli,land}/package.json` test scripts so concurrent suites stop spawning 55+ workers on a 32-core host.
- **Reuse cached shell environments for `cache = false` tasks and recognize superset dev shells (`packages/cli/src/ci/test.ts`)**:
  - Separate shell-environment capture (`cachedShellEnvironment`, keyed by flake shell derivation) from task-result caching (`task.cache`), so `nix = true` tasks with `cache = false` (such as `server-skew`) reuse the disk-cached `devShells.<name>` environment instead of invoking `nix develop` on every run while preserving identical digest isolation.
  - When `--no-cache` or `QUEST_NO_SHELL_ENV_CACHE=1` skips shell-env capture, update `inDevShell()` to recognize when the active `QUEST_DEV_SHELL` for the same repository root is `devShells.default` (or another shell whose exported store paths / variables are a verified superset of the requested shell's derivation) so `nix develop` is skipped safely without false positives from unrelated checkouts.
- **Verification**:
  - Unit tests in `packages/cli/test/test.test.ts` and `packages/cli/test/gate.test.ts` covering in-process admission, ticket frontier capping, `QUEST_WORKERS` calculation and digest exclusion, `cache = false` shell-env reuse, and superset `inDevShell()` matching (including negative cases for mismatched checkouts or missing shell vars).
  - Benchmark before/after wall times for `just check --all --no-cache`, warm `just check --all`, and `just test --all --no-cache`, confirming no task-cache digest drift on cached runs and all checks green (`just check && just test`).
