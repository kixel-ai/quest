# [M] Record CPU, wall-time, and RAM savings from quest run and configured caches

## Goal

When `hostMetrics` is opted in for the target origin, measure and log the compute, wall time, and RAM avoided by caching and path-skipping layers: per-unit `quest run` task-cache hits (reusing existing `TaskResult.seconds` plus opted-in CPU/RAM/I/O readings) and diff-based path skips, hourly delta counters from explicitly configured local cache `/metrics` endpoints (with no hardcoded maintainer ports or services), Nix substitution counts/bytes per substituter during `quest run`, and `KixelQuestForge` hit vs GitHub fallback counters.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ record `quest run` CPU/wall/RAM savings in `TaskResult` and run logs, scrape configured local cache `/metrics` and Nix substitution stats in `quest`, and track upstream `mbx` `compile_cpu_ms` as a separate follow-up (rejected: `quest run` savings only; blocking all cache-savings telemetry on upstream `mbx`).

Implementation guidance (agent's choices, revisit if needed):

- **Strict opt-in gate everywhere (local and remote):**
  - Check `telemetryConfig(kixelUrl(env), env).hostMetrics === true` before capturing resource metrics in `TaskResult`, writing `cache-savings/` logs, scraping configured `/metrics`, or attaching resource fields to remote task-cache publications. When `hostMetrics` is `false`, `TaskResult` keeps only its existing fields (`task`, `crate`, `seconds`, `reports`), nothing is logged, and remote cache uploads (`task-cache-remote.md`) omit resource measurements.
- **`quest run` task cache and diff skipping (`src/cli/task-cache.ts`, `src/cli/run.ts`):**
  - Reuse existing `TaskResult.seconds` (do not add a duplicate `wallMs`) and add optional opted-in resource fields `{ cpuMs: number | null, peakMemBytes: number | null, ioReadBytes: number | null, ioWriteBytes: number | null }` directly on `TaskResult` (pre-production: no migration shim).
  - Obtain each unit's resource readings through `quest gate`'s internal `--metrics-out` handoff from `command-resources.md` (only on platforms that support it, never touching `QUEST_GATE_RECORD` so Windows `quest run`, nested gates, and callers' own `QUEST_GATE_RECORD` logs keep working cleanly). Leave unavailable fields `null`.
  - On every `quest run` when `hostMetrics` is `true`, append one JSONL entry to `$XDG_STATE_HOME/quest/cache-savings/YYYY-MM-DD.jsonl` (mode `0600`, 90-day retention):
    - `at`, `repository`, `tier`, `devShellEvalMs`, `devShellCaptureMs`,
    - per-unit records `{ unit, task, crate, outcome: "ran" | "hit-local" | "hit-remote" | "skipped-diff", seconds, cpuMs, peakMemBytes, savedSeconds, savedCpuMs, savedPeakMemBytes, remoteLatencyMs, reportBytes }`:
      - `hit-local` and `hit-remote` populate `savedSeconds`, `savedCpuMs`, `savedPeakMemBytes` from the cached `TaskResult` (labeled as baseline estimates from the producing run).
      - `skipped-diff` records `saved*` as `null` (server rollups estimate avoided time from that task's historical median on the same OS/arch and label it as an estimate).
- **Configured local cache `/metrics` scraping (`src/cli/cache-metrics.ts`):**
  - Only when `hostMetrics` is `true` **and** endpoints are explicitly configured in `config.json[url].cacheMetrics` (or env override for tests; **zero hardcoded loopback ports** so contributors' hosts never probe ports they do not run):
    - `mbx` endpoint (Prometheus `/metrics` from an `mbx-cache` server): extract `mbx_cache_action_hits_total`, `mbx_cache_action_misses_total`, `mbx_cache_action_commits_total`, `mbx_cache_pack_blobs_total` (requested/missing), and bytes if exposed. Compute hourly deltas with short timeout (500ms), dropping partial deltas and resetting baseline on counter reset/service restart.
    - `nix` endpoint (Prometheus `/metrics` from a Nix binary cache server such as `harmonia`): extract narinfo/nar hits, misses, and bytes served deltas.
  - Never run slow full-store directory scans (such as `mbx stats --json`) in the periodic loop.
- **Nix substitution tracking (`src/cli/run.ts`):**
  - When `quest run` runs Nix dev-shell or task invocations with `hostMetrics` enabled, record per-substituter substitution counts, local-build counts, and bytes downloaded (recording only public substituter hostnames such as `cache.nixos.org` or the repository's configured Nix cache, bucketing private/IP/LAN peers as `"peer"` so no internal addresses or private store paths leak).
- **Forge cache savings (`src/cli/forge.ts`):**
  - When `hostMetrics` is `true`, append lightweight counters of `KixelQuestForge` `/forge/*` calls vs `QUEST_FORGE=github` fallbacks, total latency, and 429 counts into `cache-savings/` so GitHub quota saved by the index is measurable.
- **Upstream `mbx` follow-up (record in PR `## Follow-ups`):**
  - Add per-artifact `compile_cpu_ms` / `compile_wall_ms` metadata and O(1) `local_hits`, `remote_hits`, and `saved_compile_cpu_ms` counters to `mbx` so per-host Rust CPU-hours saved can be read without scanning the cache directory.

Tests: `TaskResult` reuses `seconds` and stores optional `{ cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes }` only when `hostMetrics` is `true`; `quest run` logs local cache hits and diff-skipped tasks when `hostMetrics` is `true` and writes nothing (and omits resource fields from `TaskResult`) when `false`; `--metrics-out` works on nested gates, skips cleanly on Windows without error, and preserves caller `QUEST_GATE_RECORD`; Prometheus `/metrics` scraper probes nothing when unconfigured, handles counter increments, counter resets, and timeouts cleanly when configured; Nix substitution summaries bucket non-public peers as `"peer"`; forge counters record `/forge` hits vs GitHub fallbacks.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - gates all cache-savings logging, `TaskResult` resource fields, and configured endpoint scraping on per-origin `hostMetrics`
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - provides `quest gate`'s `--metrics-out` channel for per-unit CPU, peak RAM, and I/O readings

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - adds `hit-remote` outcomes and honors `hostMetrics` opt-in before publishing resource fields to the remote cache
