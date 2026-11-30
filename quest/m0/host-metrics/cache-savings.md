# [M] Record CPU, wall-time, and RAM savings from quest run, mbx, and Nix caches

## Goal

Measure and log the compute, wall time, and RAM avoided by caching and path-skipping layers when `hostMetrics` is opted in: exact per-unit CPU/wall/RAM savings for `quest run` (local hits, remote hits, and diff-based path skips), hourly delta counters from local `mbx-cache` and `harmonia` `/metrics` endpoints plus Nix substitution stats during `quest run`, and `KixelQuestForge` hit vs GitHub fallback counters.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ record exact `quest run` CPU/wall/RAM savings in `TaskResult` and run logs, scrape local `mbx-cache`/`harmonia` `/metrics` and Nix substitution stats in `quest`, and track upstream `mbx` `compile_cpu_ms` as a separate follow-up (rejected: `quest run` savings only; blocking all cache-savings telemetry on upstream `mbx`).

Implementation guidance (agent's choices, revisit if needed):

- **`quest run` task cache and diff skipping (`src/cli/task-cache.ts`, `src/cli/run.ts`):**
  - Extend `TaskResult` (pre-production: update format directly) to store `{ wallMs, cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes }` observed from the populating `quest gate` run (passing a per-unit temp `QUEST_GATE_RECORD` path under the run's scratch dir so `quest run` reads the exact cgroup CPU/RAM/IO of each unit).
  - On every `quest run` when `telemetryConfig().hostMetrics` is `true`, append one JSONL entry to `$XDG_STATE_HOME/quest/cache-savings/YYYY-MM-DD.jsonl` (mode `0600`, 90-day retention) containing:
    - `at`, `repository`, `tier`, `devShellEvalMs`, `devShellCaptureMs`,
    - per-unit records `{ unit, task, crate, outcome: "ran" | "hit-local" | "hit-remote" | "skipped-diff", wallMs, cpuMs, peakMemBytes, savedWallMs, savedCpuMs, savedPeakMemBytes, remoteLatencyMs, reportBytes }`, where `hit-*` takes `saved*` directly from the cached `TaskResult`, and `skipped-diff` records the task name (and optional local rolling median cost if known, else `null` so server rollups can also apply historical task medians).
- **Local `mbx-cache` and `harmonia` `/metrics` scraping (`src/cli/cache-metrics.ts`):**
  - Only when `hostMetrics` is `true`, probe local loopback endpoints with short timeouts (e.g., 500ms, never failing the sender if absent):
    - `mbx-cache`: `http://127.0.0.1:8339/metrics` (configurable via `QUEST_MBX_METRICS_URL` for tests), extracting `mbx_cache_action_hits_total`, `mbx_cache_action_misses_total`, `mbx_cache_action_commits_total`, `mbx_cache_pack_blobs_total` (requested/missing), and bytes served/uploaded if exposed. Compute hourly deltas while guarding against service restarts (counter reset drops the partial delta and resets the baseline).
    - `harmonia`: loopback/configured Nix cache `/metrics` (when present), extracting narinfo/nar hits, misses, and bytes served deltas.
  - Never run slow full-store scans like `mbx stats --json` in the periodic loop.
- **Nix substitution tracking (`src/cli/run.ts`):**
  - When `quest run` invokes `nix develop` or Nix builds with `hostMetrics` enabled, capture lightweight substitution vs local-build counts and bytes per substituter host (using `--log-format internal-json` or summary parsing without leaking private paths or secrets; only hostnames like `nix.kixel.quest`, `cache.nixos.org`, or `"peer"`).
- **Forge cache savings (`src/cli/forge.ts`):**
  - When `hostMetrics` is `true`, log daily/hourly counters of `KixelQuestForge` `/forge/*` calls vs `QUEST_FORGE=github` fallbacks, total latency, and 429 counts into `$XDG_STATE_HOME/quest/cache-savings/` so GitHub quota saved by Kixel Quest's index is visible.
- **Upstream `mbx` follow-up (record in PR `## Follow-ups`):**
  - Add per-artifact `compile_cpu_ms` / `compile_wall_ms` metadata and O(1) `local_hits`, `remote_hits`, and `saved_compile_cpu_ms` counters to `mbx` so per-host Rust CPU-hours saved can be read in milliseconds without scanning `/var/cache/mbx`.

Tests: `TaskResult` stores and replays `{ wallMs, cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes }`; a `quest run` with a local cache hit and a diff-skipped task logs exact `savedCpuMs`/`savedWallMs` when `hostMetrics` is true and writes nothing when false; Prometheus `/metrics` delta scraper handles counter increments, counter resets on restart, and unreachable endpoints cleanly without hanging; forge call counters record `/forge` hits vs GitHub fallbacks.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - gates all cache-savings logging and scraping on `hostMetrics`
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - provides per-unit gate CPU, peak RAM, and I/O readings for `TaskResult`

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - adds `hit-remote` outcomes and remote fetch latency/bytes into the same cache-savings log
