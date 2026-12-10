# [M] Add opt-in per-command private tmpfs to quest gate on Linux

## Goal

Add an opt-in Linux flag on `quest gate` (such as `--tmpfs <size>`) that mounts a private, size-bounded tmpfs per gated command (preserving caller UID, unmounted on exit or cancellation, exported via `QUEST_GATE_TMPFS`) and accounts for its cap in the gate's memory budget, leaving non-Linux hosts and non-opted-in runs unchanged; pilot on one write-heavy gate and compare NVMe writes, peak memory, and queue time before expanding.

Non-goals: changing default host `/tmp` behavior, enabling tmpfs automatically without opt-in, moving persistent caches or retained failure artifacts onto tmpfs, or adding mount-namespace isolation on macOS or Windows.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [kixel-ai/quest#1723](https://github.com/kixel-ai/quest/issues/1723)): ✅ plan as an opt-in Linux feature in `m1` after [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) lands (rejected: closing as not worth RAM pressure and mount-namespace complexity).

Implementation design:

1. **Wait for the slot-pool gate redesign:** integrate tmpfs memory accounting directly with [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) rather than the legacy peak heuristics being removed in [kixel-ai/quest#1604](https://github.com/kixel-ai/quest/pull/1604).
2. **Linux private tmpfs with preserved caller UID (`packages/cli/src/supervise.ts`, `packages/cli/src/gate.ts`, `packages/cli/src/main.ts`):**
   - `systemd-run --user --scope` does not support `TemporaryFileSystem=`, and plain `unshare -r` remaps the caller to uid 0 (which breaks tools like PostgreSQL `initdb`). Use an unprivileged user+mount namespace that preserves the caller's own UID (such as `unshare --user --map-current-user --mount` mounting a private `tmpfs` with `size=<cap>` at a per-run directory exported in `QUEST_GATE_TMPFS`) inside the existing `systemd-run --user --scope` cgroup, verifying it works cleanly with Nix daemon sockets and standard host tools.
   - Fail loudly when `--tmpfs` is passed on an unsupported platform or kernel without unprivileged user/mount namespaces.
   - Ensure normal exit, `SIGTERM`, and scope cancellation tear down the namespace and reclaim the private tmpfs immediately with zero leaked mounts or memory.
3. **Memory budget accounting (`packages/cli/src/gate.ts`):**
   - Account for the `--tmpfs` size cap in `quest gate`'s cgroup-aware `background.slice` memory budget without double-counting tmpfs pages already charged to the cgroup's current usage, so concurrent opted-in runs cannot push `background.slice` into swap or OOM.
   - Keep persistent state and retained failure artifacts on disk, outside `QUEST_GATE_TMPFS`.
4. **Verification:**
   - Add Linux integration tests in `test/gate.test.ts` verifying: (a) caller UID is preserved inside the gated command; (b) one of two concurrent gated commands filling its private tmpfs fails with `ENOSPC` without affecting the other command's tmpfs; (c) normal exit and cancellation remove the mount and reclaim memory; (d) non-opted-in runs behave identically.
   - Pilot on one write-heavy repository gate and record matched-load before/after measurements (NVMe writes, peak cgroup memory, memory pressure, and gate queue time) in PR `## Validation`.

## Required

- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - settles gate memory accounting and supervision before adding tmpfs reservations

## Closes

- [#1723](https://github.com/kixel-ai/quest/issues/1723)
