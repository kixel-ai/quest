# [S] Enable per-scope cgroup v2 CPU fair sharing in Linux quest gate

## Goal

Linux `quest gate` scopes enable per-scope cgroup v2 CPU fair sharing under `background.slice` (handling nested `ciSlice` sub-slices and missing CPU delegation gracefully without regressing desktop priority or build throughput), verified with before/after measurements on loaded real-time media tests and builds.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2174](https://github.com/kixel-ai/quest/issues/2174)):

- ✅ Plan `[S]` in `quest gate` (rejected: Move to `dotfiles` `background.slice` only, Close).

Implementation guidance:

- **Per-scope CPU accounting/weights (`packages/cli/src/supervise.ts`, `packages/cli/src/gate.ts`):** `measuredRun` launches `systemd-run --user --scope` under `background.slice` without `CPUAccounting` or `CPUWeight`, leaving the cgroup v2 `cpu` controller disabled for child scopes so the kernel schedules per thread rather than per scope. Enable per-scope CPU fair sharing on Linux gate scopes without changing `background.slice`'s standing against the desktop session or Quest's admission CPU charges and oversubscription.
- **Nested `ciSlice` handling:** handle `ciSlice` (`background-questci<id>.slice`) deliberately so separately admitted CI gate scopes under a stage sub-slice are not starved or collapsed into one combined weight against standalone scopes.
- **Graceful delegation fallback:** detect or tolerate hosts where the systemd user manager lacks cgroup v2 `cpu` controller delegation without failing gated commands.
- **Measurement plan (required in PR `## Validation`, with a rerunnable script):**
  - Confirm `cpu` is enabled in parent `cgroup.subtree_control` (`background.slice` and any `ciSlice` sub-slice) and that each child scope exposes `cpu` in `cgroup.controllers` with the expected `cpu.weight`.
  - Measure before and after on a loaded Linux host at equal concurrency: repeated loaded and quiet runs of a latency-sensitive few-threaded test (such as `moq`'s `just test media --media-cases replacement`) alongside concurrent many-threaded builds, effective CPU per scope, build throughput, and desktop responsiveness.
  - Keep any opt-in `--latency` class out of scope; file a follow-up only if measured contention remains after per-scope fair sharing.
- **Tests:** unit tests covering `systemd-run` CPU property flags, `ciSlice` nesting behavior, and missing-delegation handling.

## Hosts

- linux - systemd user cgroup v2 cpu controller and loaded host measurement

## Closes

- [#2174](https://github.com/kixel-ai/quest/issues/2174)
