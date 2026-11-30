# [M] Record CPU, wall-time, and RAM savings from quest run and configured caches

## Goal

When `hostMetrics` is opted in for the target origin, measure and log the compute, wall time, and RAM avoided by caching and path-skipping layers into origin-partitioned local logs (`cache-savings/<url-hash>/`): per-unit `quest run` task-cache hits (reusing existing `TaskResult.seconds` plus opted-in CPU/RAM/I/O readings and recording baseline provenance separately from lookup location) and diff-based path skips, hourly delta counters from explicitly configured local cache `/metrics` endpoints (with no hardcoded maintainer ports or services), Nix substitution counts/bytes per substituter during `quest run`, and `KixelQuestForge` hit vs GitHub fallback counters.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ record `quest run` CPU/wall/RAM savings in `TaskResult` and run logs, scrape configured local cache `/metrics` and Nix substitution stats in `quest`, and track upstream `mbx` `compile_cpu_ms` as a separate follow-up (rejected: `quest run` savings only; blocking all cache-savings telemetry on upstream `mbx`).

Implementation guidance (agent's choices, revisit if needed):

- **Strict per-origin opt-in gate everywhere (local and remote):**
  - Resolve `origin = kixelUrl(io.env)` once in `quest run` and check `telemetryConfig(origin, io.env).hostMetrics === true` before capturing resource metrics in `TaskResult`, writing `cache-savings/<url-hash>/` logs, scraping configured `/metrics`, or attaching resource fields to remote task-cache publications. When `hostMetrics` is `false`, `TaskResult` keeps only its existing fields (`task`, `crate`, `seconds`, `reports`), nothing is logged, and remote cache uploads (`task-cache-remote.md`) omit resource measurements.
- **`quest run` task cache and diff skipping (`src/cli/task-cache.ts`, `src/cli/run.ts`):**
  - Reuse existing `TaskResult.seconds` (do not add a duplicate `wallMs` or nested `seconds`) and add an optional opted-in `metrics` block `{ origin: string, provenance: "local" | "remote", cpuMs: number | null, peakMemBytes: number | null, ioReadBytes: number | null, ioWriteBytes: number | null }` directly on `TaskResult` (pre-production: no migration shim), populated only when `hostMetrics` is `true` for the collection origin.
  - On a local production run, set `metrics.origin = origin` and `metrics.provenance = "local"`. When a receiver accepts a remote cache hit, set `provenance = "remote"` and `origin = receiverOrigin` immediately upon accepting the remote response (before logging telemetry or writing any local disk copy), so `--no-local-cache` direct remote hits always record `baselineProvenance: "remote"` rather than the producer's `"local"`.
  - On any cache hit, always reuse the cached pass and reports regardless of telemetry origin, but read `savedSeconds` (from `TaskResult.seconds`), `savedCpuMs`, `savedPeakMemBytes`, and `baselineProvenance` from `TaskResult.metrics` **only** when `metrics.origin === origin` (leaving them `null` when the entry's measurements belong to a different origin, so local Worker measurements never leak into production's savings log).
  - To invoke `quest gate` internally with `--metrics-out` and `--telemetry-origin <origin>` without breaking when `PATH` holds an older pinned `quest`, launch the **current `quest` executable itself** (using the same `process.execPath` / entry-script resolution pattern `src/cli/agent.ts` already uses for `quest agent run`), or omit `--metrics-out` / `--telemetry-origin` whenever an external `quest` from `PATH` is used whose support cannot be established. Never overwrite `QUEST_GATE_RECORD`, skip `--metrics-out` on Windows, keep nested units inside any enclosing gate's cgroup hierarchy, and leave unavailable measurements `null`.
  - On every `quest run` when `hostMetrics` is `true` for `origin`, append one JSONL entry to `$XDG_STATE_HOME/quest/cache-savings/<url-hash>/YYYY-MM-DD.jsonl` (mode `0600`, 90-day retention):
    - `at`, `repository`, `tier`, `devShellEvalMs`, `devShellCaptureMs`,
    - per-unit records `{ unit, task, crate, outcome: "ran" | "hit-local" | "hit-remote" | "skipped-diff", baselineProvenance: "local" | "remote" | null, seconds, cpuMs, peakMemBytes, savedSeconds, savedCpuMs, savedPeakMemBytes, remoteLatencyMs, reportBytes }`:
      - `hit-local` and `hit-remote` populate `savedSeconds`, `savedCpuMs`, `savedPeakMemBytes`, and `baselineProvenance` from `TaskResult.metrics` when `metrics.origin === origin` (labeled as baseline estimates from the producing run), else `null`.
      - `skipped-diff` records `saved*` and `baselineProvenance` as `null` (server rollups estimate avoided time from that task's historical median on the same OS/arch and label it as an estimate).
- **Configured local cache `/metrics` scraping (`src/cli/cache-metrics.ts`):**
  - Only when `hostMetrics` is `true` for `origin` **and** endpoints are explicitly configured in `config.json[origin].cacheMetrics` (or env override for tests; **zero hardcoded loopback ports** so contributors' hosts never probe ports they do not run):
    - `mbx` endpoint (Prometheus `/metrics` from an `mbx-cache` server): extract `mbx_cache_action_hits_total`, `mbx_cache_action_misses_total`, `mbx_cache_action_commits_total`, `mbx_cache_pack_blobs_total` (requested/missing), and bytes if exposed. Compute hourly deltas with short timeout (500ms), dropping partial deltas and resetting baseline on counter reset/service restart.
    - `nix` endpoint (Prometheus `/metrics` from a Nix binary cache server such as `harmonia`): extract narinfo/nar hits, misses, and bytes served deltas.
  - Never run slow full-store directory scans (such as `mbx stats --json`) in the periodic loop.
- **Nix substitution tracking (`src/cli/run.ts`):**
  - When `quest run` runs Nix dev-shell or task invocations with `hostMetrics` enabled for `origin`, record per-substituter substitution counts, local-build counts, and bytes downloaded (recording only public substituter hostnames such as `cache.nixos.org` or the repository's configured Nix cache, bucketing private/IP/LAN peers as `"peer"` so no internal addresses or private store paths leak).
- **Forge cache savings (`src/cli/forge.ts`):**
  - When `hostMetrics` is `true` for `origin`, append lightweight counters of `KixelQuestForge` `/forge/*` calls vs `QUEST_FORGE=github` fallbacks, total latency, and 429 counts into `cache-savings/<url-hash>/` so GitHub quota saved by the index is measurable.
- **Upstream `mbx` follow-up (record in PR `## Follow-ups`):**
  - Add per-artifact `compile_cpu_ms` / `compile_wall_ms` metadata and O(1) `local_hits`, `remote_hits`, and `saved_compile_cpu_ms` counters to `mbx` so per-host Rust CPU-hours saved can be read without scanning the cache directory.

Tests: `TaskResult` reuses `seconds` and stores optional `metrics` (`{ origin, provenance, cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes }`) only when `hostMetrics` is `true` for the collection origin; a cached pass collected under one origin still hits and replays reports under another origin without leaking its `metrics` into the other origin's savings log; a direct remote hit (including with `--no-local-cache`) sets `provenance: "remote"` before logging telemetry or writing any disk copy; `quest run` invokes its own matching `quest` executable for `--metrics-out` / `--telemetry-origin` (or omits them when an external `PATH` binary is used), skips cleanly on Windows, preserves caller `QUEST_GATE_RECORD`, and writes origin-partitioned `cache-savings/<url-hash>/` logs only when opted in; Prometheus `/metrics` scraper probes nothing when unconfigured, handles counter increments, resets, and timeouts cleanly when configured; Nix substitution summaries bucket non-public peers as `"peer"`; forge counters record `/forge` hits vs GitHub fallbacks.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - gates all cache-savings logging, `TaskResult` resource fields, and configured endpoint scraping on per-origin `hostMetrics`
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - provides `quest gate`'s `--metrics-out` and `--telemetry-origin` handoff for per-unit CPU, peak RAM, and I/O readings

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - adds `hit-remote` outcomes, sets `provenance: "remote"` when caching fetched passes locally, and honors `hostMetrics` opt-in before publishing resource fields to the remote cache
