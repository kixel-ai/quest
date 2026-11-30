# [M] Collect hardware specs and hourly host resource rollups in quest records sender

## Goal

Define the shared `HostMetricsUpload` wire schema (`HostSpec`, `HostRollup`, `HostGateRun`, `HostAdmitWait`, `CacheSavingsSummary`, and `CacheScrapeDelta`) in `src/core/`, add an opt-in 60-second in-process host sampler to `quest records sender` that rolls CPU, cgroup workload groups (classifying only cgroups Quest creates or systemd standards by default, plus optional user-configured slice prefixes), RAM/swap/OOM, PSI stalls, disk/I/O, network RX/TX bytes, active gate/agent slots, and daily cache/worktree sizes into compact hourly buckets with zero subprocesses on Linux (and best-effort OS stats on macOS/Windows), and queue origin-isolated hourly uploads (draining only that origin's `host-runs/<url-hash>/` and `cache-savings/<url-hash>/` logs) to `POST /host-metrics` with 7-day expiry and backoff.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ collect the full core resource set (hardware spec, CPU + cgroup groups, RAM/swap/OOM, PSI stalls, disk/IO, network RX/TX bytes) plus opted-in gate runs, pre-launch admission waits, and cache savings strictly under the per-origin `hostMetrics` opt-in, skipping Linux RAPL power for now.

Implementation guidance (agent's choices, revisit if needed):

- **Core wire schema (`src/core/host-metrics.ts`, exported from `src/core/index.ts`):**
  - Follow `src/core/quota.ts`'s strict parser pattern (`parseHostMetrics(value, now)`): exact fields, bounded array/string limits, 7-day max sample age, no arbitrary command arguments or paths that could leak secrets.
  - `HostSpec`: `{ host, os, arch, cpuModel, physicalCores, logicalCores, memTotalBytes, diskTotalBytes, isBattery }`.
  - Fixed workload group enum defined directly in `src/core/host-metrics.ts`: `["gated", "worktree", "nix", "agents", "ci", "land", "other"]`.
  - Self-contained Linux cgroup v2 path classification (first match wins, implemented directly here):
    1. User-configured slice/unit prefixes from `config.json[url].cgroupGroups` (optional map of group name in `["land", "ci", "agents", "nix"]` to cgroup path prefixes, so hosts running dedicated CI, land, Nix-build, or agent slices get exact attribution without hardcoding any host's layout).
    2. Built-in defaults matching only cgroups Quest actually creates or standard systemd units:
       - `gated`: path contains `/quest-gate-` or equals the user manager's `background.slice`
       - `worktree`: path contains `/quest-worktree-`
       - `nix`: path ends with `/nix-daemon.service`
       - `other`: all remaining cgroups
    - Omit empty unconfigured optional groups (`agents`, `ci`, `land`) from a host's rollup when zero prefixes are configured and no matching cgroup exists, so `/factory` does not show misleading 0% buckets on default contributor hosts.
  - `HostRollup` (one hourly bucket `[start, end]`):
    - `samples`: count of 60s ticks inside the bucket.
    - `cpu`: `{ userMs, systemMs, iowaitMs, idleMs, stealMs, load1mMean, load1mMax }` plus `groups` keyed by the fixed workload group enum with `{ cpuMs, memMeanBytes, memMaxBytes, ioReadBytes, ioWriteBytes, psiCpuSomeMs, psiCpuFullMs, psiMemSomeMs, psiMemFullMs, psiIoSomeMs, psiIoFullMs }`.
    - `memory`: `{ usedMeanBytes, usedP95Bytes, usedMaxBytes, availMinBytes, swapUsedMaxBytes, majorFaults, oomKills }`.
    - `psi`: host-wide cumulative `total` ms deltas for `cpuSome`, `cpuFull`, `memSome`, `memFull`, `ioSome`, `ioFull`.
    - `disk`: `{ freeMinBytes, totalBytes, readBytes, writeBytes, ioTimeMs, caches: { questTasksBytes, mbxBytes, nixStoreBytes, worktreesBytes } }` (directory sizes refreshed at most once per 24h at low priority, `null` when unavailable).
    - `network`: `{ overlayRxBytes, overlayTxBytes, physicalRxBytes, physicalTxBytes, rxDrops, txDrops }` (from `/proc/net/dev`, skipping loopback `lo`, splitting tunnel/overlay interfaces like `tailscale*`/`wg*`/`utun*` from physical NICs).
    - `slots`: `{ activeAgentsMax, activeGatesMax, queuedGatesMax }`.
  - `HostMetricsUpload`: `{ host, at, spec, rollups, gateRuns, admitWaits, cacheSavings, cacheScrapes }`.
- **Origin-isolated in-process sampler and uploader (`src/cli/host-metrics.ts`, wired into `quest records sender` in `src/cli/main.ts`):**
  - Discover all opted-in origins on each pass from `config.json` (every origin key whose `hostMetrics === true`, unioned with `kixelUrl(env)` when opted in), so alternate origins configured in a terminal via `QUEST_KIXEL_URL` are discovered and drained by the installed user service even though its unit environment does not set `QUEST_KIXEL_URL`.
  - For each discovered origin `url`, verify `telemetryConfig(url, env).hostMetrics === true` and `tokenFor(url, env) !== null` before sampling, draining, or retrying queued files (and if `hostMetrics` is flipped to `false` for `url`, drop queued uploads in `records/host-metrics/<url-hash>/pending/` and stop sampling for `url` immediately). Each origin keeps its own independent token, drain cursor, and backoff state.
  - Partition all local raw logs, drain cursors, and pending upload queues strictly by `digest(url)`: `host-runs/<url-hash>/`, `cache-savings/<url-hash>/`, and `records/host-metrics/<url-hash>/pending/`. Each origin's pass drains **only** `<url-hash>`'s logs, so local Worker testing under `QUEST_KIXEL_URL` never leaks into production payloads.
  - On Linux, sample every 60 seconds using pure `readFileSync` of `/proc/stat`, `/proc/meminfo`, `/proc/vmstat`, `/proc/pressure/{cpu,memory,io}`, `/proc/diskstats`, `/proc/net/dev`, and `/sys/fs/cgroup` group files (computing exclusive cgroup CPU = cgroup minus measured child groups so short-lived scopes roll up into their parent slice, and dropping reboot-spanning intervals when `/proc/stat` `btime` advances).
  - On macOS/Windows, sample OS-level CPU/RAM/loadavg/disk/network best-effort without heavy subprocesses, setting Linux-only fields (`psi`, cgroup `groups`) to `null`.
  - Expire queued payloads older than 7 days, apply `Retry-After` / exponential backoff on 5xx, 404 (while `POST /host-metrics` is not yet deployed), or network errors, and stop on 401 (matching `src/cli/quota.ts`).

Tests: `parseHostMetrics` accepts valid payloads and rejects unknown fields, negative counters, invalid group/command/recipe names, or samples older than 7 days; Linux sampler computes accurate deltas across fixture `/proc` and `/sys/fs/cgroup` trees (including exclusive cgroup CPU subtraction, reboot/counter-reset filtering, built-in `gated`/`worktree`/`nix`/`other` classification, and optional `cgroupGroups` prefixes); macOS/Windows fallback produces valid rollups with `null` Linux-only fields; sender discovers all opted-in origins from `config.json` without `QUEST_KIXEL_URL` in its environment and drains each origin's `host-runs/`, `cache-savings/`, and pending queue with its own token and backoff while keeping origins strictly isolated; sender does zero sampling/uploading and drops pending uploads for an origin when `hostMetrics` is `false`; uploader queues, expires after 7 days, backs off on 404/503, and stops on 401.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - checks per-origin `hostMetrics` opt-in before sampling, draining, or uploading
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - produces origin-partitioned `host-runs/<url-hash>/` gate runs and pre-launch `agent-admit` waits
- [Cache savings](/quest/m0/host-metrics/cache-savings.md) - produces origin-partitioned `cache-savings/<url-hash>/` logs and configured cache `/metrics` deltas
