# [L] Collapse quest gate and supervise into a slot semaphore and scope wrapper

## Goal

Replace `quest gate`'s 3,790-line adaptive OS resource scheduler, libc FFI `getpwuid_r` lookup, PSI/memory heuristics, CAS ledger v4, backfill lanes, and double-forked FD-5 cgroup-holder handshake with a ~400-line host slot/memory-floor semaphore plus `systemd-run --user --scope` (or process-group) descendant reaping, preserving `quest gate <cmd>`, `quest gate admit [--try|--probe]`, OOM headroom, and descendant cleanup while cutting ~6,600 LoC across source and tests.

Non-goals: removing `quest gate` or `quest gate admit [--try|--probe]` (kept for `/quest-yolo` and [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md)), or changing Claude Code's 55-minute `BASH_MAX_TIMEOUT_MS` cap.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, superseding the deleted `gate-bounded-backfill.md` and `gate-short-job-memory.md` quests and closing [#2124](https://github.com/kixel-ai/quest/issues/2124) and [#2411](https://github.com/kixel-ai/quest/issues/2411)): ✅ collapse `quest gate` and `sys/supervise.ts` into a simple slot + available-memory-floor semaphore with `systemd-run --user --scope` reaping (rejected: keeping the adaptive per-command CPU/RAM ledger and patching its heuristics with bounded backfill and command-family normalization; lighter trim dropping only FFI/tmpfs/backfill).

Implementation:

- **Replace the adaptive scheduler (`packages/cli/src/ci/gate.ts`, `gate-runs.ts`, `gate-lifetime.ts`, `gate-tmpfs.ts`, `admission.ts`, `job.ts`)**:
  - Replace the versioned CAS ledger, per-command CPU/RAM/timeout learning (`gate-runs.ts`), `finish`/`start` tiers, light/quick/priority backfill lanes, `--tmpfs` (`gate-tmpfs.ts`), Linux PSI readers, and `bun:ffi` `dlopen` `getpwuid_r` (`packages/cli/src/bun-ffi.d.ts`, `PW_DIR` struct offsets) with a small cross-process slot lock directory under `$XDG_STATE_HOME/quest/gate/` (or `os.tmpdir()` fallback) using atomic lockfiles with PID liveness checks, an `os.availableParallelism()`-derived slot count, and an available-memory floor so the host stays within safe memory headroom without per-command history or head-of-line backfill starvation.
  - Keep the ~20-line macOS `vm_stat` reclaimable-file-cache calculation (`darwinMemory`) and macOS idle-host exemption (`idleFloor: false` on darwin, from `gate.ts:124-128,438-453`) rather than bare `os.freemem()`, so Macs with warm file cache never stall when idle; use `MemAvailable` on Linux and `os.freemem()` on Windows.
  - Keep nested `quest gate` pass-through (via an env marker), fixed `--timeout` deadline enforcement (default 55m), and `quest gate admit [--try|--probe]` outputting the JSON shape (`os`, `arch`, `nix`, CPU/memory/slot headroom, and local `quota` if configured) that `/quest-yolo` and `quest next --hosts` read.
  - Keep a minimal ~40-line `packages/cli/src/telemetry/host-runs.ts` JSONL logger recording gate wall duration, admission wait, exit status, and `admit` waits (with cgroup-derived `cpuMs: null`, `peakMemBytes: null`, `ioReadBytes: null`, `ioWriteBytes: null`, which `CommandMetrics` already accepts as nullable) so `ci/test.ts`, `ci/admission.ts`, `host-logs.ts`, and `v_host_gate_runs` stay populated while dropping cgroup resource sampling and `argvName` usage from `gate.ts` (keeping `server-skew` green).
- **Simplify process supervision (`packages/cli/src/sys/supervise.ts`, `packages/cli/src/sys/interrupt.ts`)**:
  - Replace the 853-line double-forked FD-5 cgroup-holder handshake and cgroup `cpu.stat`/`memory.peak`/`io.stat` readers with a thin `systemd-run --user --scope --quiet --collect` launcher on Linux (falling back cleanly to detached process groups when no user systemd manager exists, and process groups / Job Objects on macOS and Windows) that forwards signals and reaps every descendant on exit or timeout.
- **Docs & tests**:
  - Update `docs/gate.md`, `packages/cli/src/commands/ci.ts` `--help`, and `packages/cli/test/gate.test.ts` / `admission.test.ts` to test slot concurrency, memory-floor waiting, nested pass-through, `--try`/`--probe`, timeout cancellation, and descendant reaping; delete obsolete `gate-runs.test.ts`, `gate-tmpfs.test.ts`, and `supervise.test.ts` cgroup-handshake tests.
  - Verification: `just check`, `just test`, and `server-skew` pass.

## Closes

- [#2124](https://github.com/kixel-ai/quest/issues/2124)
- [#2411](https://github.com/kixel-ai/quest/issues/2411)

## Related

- [Add fleet host probing, reviewer readiness, and routeCommand to quest next](/quest/m0/coordinator-fleet-scheduling.md) - reads `quest gate admit --probe`
- [Drop transcript forensics and decision attribution](/quest/m0/drop-transcript-forensics.md) - removes `argvName` parser from `core/command.ts` once `gate.ts` stops calling it
