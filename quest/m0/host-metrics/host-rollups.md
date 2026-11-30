# [M] Collect hardware specs and hourly host resource rollups in quest records sender

## Goal

Define the shared `HostMetricsUpload` wire schema (`HostSpec`, `HostRollup`, `HostGateRun`, `HostAdmitWait`, `CacheSavingsSummary`, and `CacheScrapeDelta`) in `src/core/`, add an opt-in 60-second in-process host sampler to `quest records sender` that rolls CPU, self-contained cgroup workload groups, RAM/swap/OOM, PSI stalls, disk/I/O, network RX/TX bytes, active gate/agent slots, and daily cache/worktree sizes into compact hourly buckets with zero subprocesses on Linux (and best-effort OS stats on macOS/Windows), and queue hourly uploads to `POST /host-metrics` with 7-day expiry and backoff.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ collect the full core resource set (hardware spec, CPU + cgroup groups, RAM/swap/OOM, PSI stalls, disk/IO, network RX/TX bytes) plus opted-in gate runs, pre-launch admission waits, and cache savings strictly under the per-origin `hostMetrics` opt-in, skipping Linux RAPL power for now.

Implementation guidance (agent's choices, revisit if needed):

- **Core wire schema (`src/core/host-metrics.ts`, exported from `src/core/index.ts`):**
  - Follow `src/core/quota.ts`'s strict parser pattern (`parseHostMetrics(value, now)`): exact fields, bounded array/string limits, 7-day max sample age, no arbitrary command arguments or paths that could leak secrets.
  - `HostSpec`: `{ host, os, arch, cpuModel, physicalCores, logicalCores, memTotalBytes, diskTotalBytes, isBattery }`.
  - Fixed workload group enum defined directly in `src/core/host-metrics.ts`: `["land", "ci", "gated", "agents", "nix", "other"]` (no host-specific or third-party app names hardcoded in the public CLI).
  - Self-contained Linux cgroup v2 path classification (first match wins, implemented directly here):
    1. `land`: path contains `/quest-land`
    2. `ci`: path starts with `/ci.slice`
    3. `gated`: path contains `/quest-gate-` or equals the user manager's `background.slice`
    4. `nix`: path starts with `/nixbuild.slice` or ends with `/nix-daemon.service`
    5. `agents`: path contains `/quest-agent-` or matches a configured user slice/unit prefix (optional `config.json[url].agentSlices` array for hosts whose agent launcher uses a dedicated slice)
    6. `other`: all remaining cgroups
  - `HostRollup` (one hourly bucket `[start, end]`):
    - `samples`: count of 60s ticks inside the bucket.
    - `cpu`: `{ userMs, systemMs, iowaitMs, idleMs, stealMs, load1mMean, load1mMax }` plus `groups` keyed by the fixed workload group enum with `{ cpuMs, memMeanBytes, memMaxBytes, ioReadBytes, ioWriteBytes, psiCpuSomeMs, psiCpuFullMs, psiMemSomeMs, psiMemFullMs, psiIoSomeMs, psiIoFullMs }`.
    - `memory`: `{ usedMeanBytes, usedP95Bytes, usedMaxBytes, availMinBytes, swapUsedMaxBytes, majorFaults, oomKills }`.
    - `psi`: host-wide cumulative `total` ms deltas for `cpuSome`, `cpuFull`, `memSome`, `memFull`, `ioSome`, `ioFull`.
    - `disk`: `{ freeMinBytes, totalBytes, readBytes, writeBytes, ioTimeMs, caches: { questTasksBytes, mbxBytes, nixStoreBytes, worktreesBytes } }` (directory sizes refreshed at most once per 24h at low priority, `null` when unavailable).
    - `network`: `{ overlayRxBytes, overlayTxBytes, physicalRxBytes, physicalTxBytes, rxDrops, txDrops }` (from `/proc/net/dev`, skipping loopback `lo`, splitting tunnel/overlay interfaces like `tailscale*`/`wg*`/`utun*` from physical NICs).
    - `slots`: `{ activeAgentsMax, activeGatesMax, queuedGatesMax }`.
  - `HostMetricsUpload`: `{ host, at, spec, rollups, gateRuns, admitWaits, cacheSavings, cacheScrapes }` where `gateRuns` and `admitWaits` drain opted-in `host-runs/` logs and `cacheSavings`/`cacheScrapes` drain `cache-savings/` logs plus configured `/metrics` deltas.
- **In-process sampler and uploader (`src/cli/host-metrics.ts`, wired into `quest records sender` in `src/cli/main.ts`):**
  - Check `telemetryConfig(url, env).hostMetrics` on each pass (including before draining or retrying any queued files, so opting out via `quest setup --no-host-metrics` drops queued uploads and stops sampling immediately!).
  - On Linux, sample every 60 seconds using pure `readFileSync` of `/proc/stat`, `/proc/meminfo`, `/proc/vmstat`, `/proc/pressure/{cpu,memory,io}`, `/proc/diskstats`, `/proc/net/dev`, and `/sys/fs/cgroup` group files (computing exclusive cgroup CPU = cgroup minus measured child groups so short-lived scopes roll up into their parent slice, and dropping reboot-spanning intervals when `/proc/stat` `btime` advances).
  - On macOS/Windows, sample OS-level CPU/RAM/loadavg/disk/network best-effort without heavy subprocesses, setting Linux-only fields (`psi`, cgroup `groups`) to `null`.
  - Queue completed hourly payloads under `$XDG_STATE_HOME/quest/records/host-metrics/<url-hash>/pending/`, expiring payloads older than 7 days and applying `Retry-After` / exponential backoff on 5xx, 404 (while `POST /host-metrics` is not yet deployed), or network errors, and stopping on 401 (matching `src/cli/quota.ts`).

Tests: `parseHostMetrics` accepts valid payloads and rejects unknown fields, negative counters, invalid group/command/recipe names, or samples older than 7 days; Linux sampler computes accurate deltas across fixture `/proc` and `/sys/fs/cgroup` trees (including exclusive cgroup CPU subtraction, reboot/counter-reset filtering, and optional `agentSlices` classification); macOS/Windows fallback produces valid rollups with `null` Linux-only fields; sender does zero sampling/uploading and drops pending uploads when `hostMetrics` is `false`; uploader queues, expires after 7 days, backs off on 404/503, and stops on 401.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - checks per-origin `hostMetrics` opt-in before sampling, draining, or uploading
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - produces `host-runs/` gate runs and pre-launch `agent-admit` waits included in hourly uploads
- [Cache savings](/quest/m0/host-metrics/cache-savings.md) - produces `cache-savings/` logs and configured cache `/metrics` deltas included in hourly uploads
