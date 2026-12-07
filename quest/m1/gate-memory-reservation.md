# [M] Reserve quest gate memory from measured per-command peaks and drop exited charges

## Goal

`quest gate` stops charging a flat 4 GiB for already-exited Linux cgroup commands and low-memory commands (`bun test`, `bun run`, etc.) by dropping phantom exited-cgroup charges and reserving memory from recent per-command measured peaks in strict FIFO order (falling back to 4 GiB when cold), cutting the 35% of agent gate queue wait caused by false memory contention without increasing OOM risk or starving heavy builds.

Non-goals: head-of-line queue backfill (revisit only if host-usage traces still show heavy-job HOL blocking after peak reservations land), changing `quest agent admit`'s conservative memory floor, or modifying `mbx-scheduler`.

## Plan

Measured across three Linux agent hosts over 7 days (2026-11-29 to 2026-12-06): cheap gated commands (<10 CPU-s) queued 294 h to run 41 h (35% of all 839 h of gate queue time), with memory holding 97-98% of waits while hosts averaged 34-39% CPU busy. Verified in `packages/cli/src/gate.ts`:

- `standing()` unconditionally adds `limits.memory` (4 GiB) for 60 s (`RECENT_MS`) whenever an admission's cgroup is gone (`current === undefined`), even when a 50 MiB command already exited and freed its memory.
- Running cheap commands measured at e.g. 100 MiB still reserve `max(peak, 4 GiB) - current` = 3.9 GiB of phantom headroom for 60 s.
- `admit()` charges every queued caller `ahead` and the arriving caller a flat `limits.memory` (4 GiB).

Decided 2026-12-06 (maintainer, `/quest-import` of [kixel-ai/quest#1491](https://github.com/kixel-ai/quest/issues/1491)): ✅ drop exited-cgroup phantom charges and reserve from a local per-command measured peak cache in strict FIFO order (rejected: also adding bounded head-of-line backfill in the first pass).

- **Exited cgroups:** once a Linux cgroup scope finishes and is gone (`!running`), stop holding a 4 GiB reservation for the remaining 60 s window; keep the short settling window only for newly admitted running commands whose first memory sample has not landed yet.
- **Local per-command peak cache:** persist rolling recent measured peak memory (keyed by effective command + working context, independent of opt-in `host-runs` telemetry) under `$XDG_CACHE_HOME/quest/gate/`, and isolate `XDG_CACHE_HOME` in `test/state.ts` (alongside `XDG_STATE_HOME` and `XDG_CONFIG_HOME`) so tests never read or pollute the host's real peak cache. Cold or changed workloads fall back to `limits.memory` (4 GiB); warm entries reserve `clamp(peak * safetyHeadroom, floor, limits.memory)`.
- **Per-entry ledger reservation:** store an optional `reserve?: number` on `Admission` (keeping ledger format compatible) so `standing()` and `admit()` sum each running/queued caller's actual `reserve` instead of multiplying `ahead * limits.memory`, and bound running headroom to `max(peak, reserve) - current`. Keep `quest agent admit` conservative since spawned agents start arbitrary builds.
- **Verification:** replay real host gate traces (from `kixel-ai/dotfiles#674`'s `host-usage` data) to measure before/after queue wait percentiles and peak memory headroom, plus unit tests covering cold fallback, warm cheap commands running concurrently without blocking on 4 GiB phantom charges, exited cgroup release, heavy-command reservation safety, and FIFO preservation.

## Closes

- [#1491](https://github.com/kixel-ai/quest/issues/1491)
