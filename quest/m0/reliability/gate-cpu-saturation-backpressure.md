# [S] Add CPU-saturation backpressure to quest gate and admit --probe

## Goal

Prevent `quest gate` and cross-host `quest gate admit --probe` routing from continuing to pile commands and agents onto CPU-saturated Linux and macOS hosts (culprit: [kixel-ai/quest#2495](https://github.com/kixel-ai/quest/pull/2495) dropped Linux PSI and hardcoded `pressure: null` / `waited.load: 0`, alongside the pre-existing macOS blind spot): post-`#2495` telemetry on a 64-vCPU Linux host (`azure-x64`) recorded `3.80` load/core (`223.06` load average) and `50.5%` CPU stall at `18/32` slots while `admit --probe` still returned `ready: true`, and on a 15-core macOS host (`mini`) load hit `2.91`/core while `ready: true`.

Non-goals: restoring the pre-`#2495` per-command cgroup CPU estimator or `QUEST_GATE_STAGE` scheduler, or changing Windows admission (where neither `/proc/pressure/cpu` nor POSIX `loadavg` applies).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after post-[#2495](https://github.com/kixel-ai/quest/pull/2495) telemetry confirmed 50.5% CPU stall / 3.80 load/core on Linux with `admit --probe` reporting `ready: true`): ✅ add lightweight CPU-saturation backpressure using Linux PSI (`/proc/pressure/cpu`) and macOS `os.loadavg()` per effective core to `packages/cli/src/ci/gate.ts` and `packages/cli/src/ci/admission.ts` (rejected: closing [#2493](https://github.com/kixel-ai/quest/issues/2493) as superseded by `#2495`; leaving CPU saturation unguarded).

Implementation:

- **Lightweight host CPU-saturation signal (`packages/cli/src/ci/gate.ts`)**:
  - Extend `Host` with a lightweight `pressure()` reader (replaceable in tests; returns `null` on Windows or when unavailable):
    - **Linux**: parse `/proc/pressure/cpu` (`some avg10=... avg60=...`). Account for multi-threaded `rustc`/`cargo nextest`, `ci-slot` guests, and `nix-daemon` bursts that run outside the caller's slot count by checking both sustained stall (`avg60`) and acute spike (`avg10` with bounded hysteresis so simultaneous bursts do not all slip past admission together).
    - **macOS**: compute normalized load from `os.loadavg()` divided by effective core count (`Math.max(availableParallelism(), cpus().length)`), checking 1-minute and 5-minute load/core with hysteresis so transient single-second blips do not flap admission while sustained overload (`> 1.5–2.0`/core) trips backpressure.
  - In `blocked()` (`packages/cli/src/ci/gate.ts:302`), return `wait("load")` when CPU saturation exceeds threshold and at least one command is already running (or another non-gated burst is saturating the host, while guaranteeing forward progress: `QUEST_GATE_PRIORITY=1` still bypasses non-memory pressure, and never deadlocking a lone command on an otherwise idle host if pressure cannot clear on its own).
  - Record real `waited.load` milliseconds in `gate()` (`packages/cli/src/ci/gate.ts:432`) instead of hardcoded `load: 0`.
- **Surface pressure in `quest gate admit --probe` (`packages/cli/src/ci/admission.ts`, `packages/cli/src/commands/gate.ts`)**:
  - Populate `cpu.pressure` in `capacity()` (`packages/cli/src/ci/admission.ts:68`) from `host.pressure()` instead of hardcoded `null`, and return `reason: "load"` / `ready: false` when the host is CPU-saturated so fleet coordinators (`quest next --hosts` / `rankFleet`) route new agents to idle hosts instead of piling onto a saturated host.
  - Keep the JSON schema (`quest schema gate-admit` / `--probe`) consistent and well-typed across Linux, macOS, and Windows.
- **Tests (`packages/cli/test/gate.test.ts`, `packages/cli/test/admission.test.ts`)**:
  - Add mocked unit tests covering: Linux `/proc/pressure/cpu` parsing and acute+sustained saturation thresholds (including multi-thread / `nix-daemon` bursts when slots are still below cap), macOS `loadavg`/core normalization and threshold hysteresis, `admit --probe` reporting non-null `cpu.pressure` and `reason: "load"`, `waited.load` telemetry accumulation, priority bypass, and zero-running non-deadlock behavior.
- **Verification**: `just check` and `just test`.

## Closes

- [#2493](https://github.com/kixel-ai/quest/issues/2493)

## Related

- [kixel-ai/quest#2578](https://github.com/kixel-ai/quest/issues/2578) - ordinary vs priority gate memory race in `blocked()` (`packages/cli/src/ci/gate.ts`)
- [Harden local locks, atomic state writes, and gate supervision](/quest/m0/reliability/local-locks-and-gate-hardening.md) - also touches `packages/cli/src/ci/gate.ts`
