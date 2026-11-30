# [M] Collect hardware specs and hourly host resource rollups in quest records sender

## Goal

Define the shared `HostMetricsUpload` wire schema (`HostSpec`, `HostRollup`, non-agent `HostGateRun`, and `CacheSavingsSummary`) in `src/core/`, add an opt-in 60-second in-process host sampler to `quest records sender` that rolls CPU, cgroup workload groups, RAM/swap/OOM, PSI stalls, disk/I/O, network RX/TX bytes, active gate/agent slots, and daily cache/worktree sizes into compact hourly buckets with zero subprocesses on Linux (and best-effort OS stats on macOS/Windows), and queue hourly uploads to `POST /host-metrics` with 7-day expiry and backoff.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ collect the full core resource set (hardware spec, CPU + cgroup groups, RAM/swap/OOM, PSI stalls, disk/IO, network RX/TX bytes) plus non-agent gate runs and cache savings under the `hostMetrics` opt-in, skipping Linux RAPL power for now.

Implementation guidance (agent's choices, revisit if needed):

- **Core wire schema (`src/core/host-metrics.ts`, exported from `src/core/index.ts`):**
  - Follow `src/core/quota.ts`'s strict parser pattern (`parseHostMetrics(value, now)`): exact fields, bounded sizes, 7-day max sample age, no arbitrary strings or paths that could leak secrets.
  - `HostSpec`: `{ host, os, arch, cpuModel, physicalCores, logicalCores, memTotalBytes, diskTotalBytes, isBattery }`.
  - `HostRollup` (one hourly bucket `[start, end]`):
    - `samples`: count of 60s ticks inside the bucket.
    - `cpu`: `{ userMs, systemMs, iowaitMs, idleMs, stealMs, load1mMean, load1mMax }` plus `groups` keyed by fixed workload group (`agents`, `gated`, `ci`, `land`, `nix`, `t3`, `other`, matching `host-usage`'s cgroup classification rules on Linux) with `{ cpuMs, memMeanBytes, memMaxBytes, ioReadBytes, ioWriteBytes, psiCpuSomeMs, psiCpuFullMs, psiMemSomeMs, psiMemFullMs, psiIoSomeMs, psiIoFullMs }`.
    - `memory`: `{ usedMeanBytes, usedP95Bytes, usedMaxBytes, availMinBytes, swapUsedMaxBytes, majorFaults, oomKills }`.
    - `psi`: host-wide cumulative `total` ms deltas for `cpuSome`, `cpuFull`, `memSome`, `memFull`, `ioSome`, `ioFull`.
    - `disk`: `{ freeMinBytes, totalBytes, readBytes, writeBytes, ioTimeMs, caches: { questTasksBytes, mbxBytes, nixStoreBytes, worktreesBytes } }` (directory sizes refreshed at most once per 24h at low priority, `null` when unavailable).
    - `network`: `{ tailscaleRxBytes, tailscaleTxBytes, otherRxBytes, otherTxBytes, rxDrops, txDrops }` (from `/proc/net/dev`, skipping loopback `lo`).
    - `slots`: `{ activeAgentsMax, activeGatesMax, queuedGatesMax }`.
  - `HostMetricsUpload`: `{ host, at, spec, rollups, gateRuns, cacheSavings, cacheScrapes }` where `gateRuns` drains opted-in non-agent runs from `host-runs/` and `cacheSavings`/`cacheScrapes` drains `cache-savings/` and hourly `mbx-cache`/`harmonia` counter deltas.
- **In-process sampler (`src/cli/host-metrics.ts`, wired into `quest records sender` in `src/cli/main.ts`):**
  - Check `telemetryConfig(env).hostMetrics` on each pass; when `false`, do zero sampling, file reads, or uploads.
  - On Linux, sample every 60 seconds using pure `readFileSync` of `/proc/stat`, `/proc/meminfo`, `/proc/vmstat`, `/proc/pressure/{cpu,memory,io}`, `/proc/diskstats`, `/proc/net/dev`, and `/sys/fs/cgroup` group files (counting exclusive cgroup CPU = cgroup minus measured child groups so short-lived scopes roll up cleanly into their parent slice, and dropping reboot-spanning intervals when boot time advances).
  - On macOS/Windows, sample OS-level CPU/RAM/loadavg/disk/network best-effort without heavy subprocesses, setting Linux-only fields (`psi`, cgroup `groups`) to `null`.
  - Queue completed hourly payloads under `$XDG_STATE_HOME/quest/records/host-metrics/<url-hash>/pending/`, expiring payloads older than 7 days and applying `Retry-After` / exponential backoff on 5xx, 404 (while `POST /host-metrics` is not yet deployed), or network errors, and stopping on 401 (matching `src/cli/quota.ts`).

Tests: `parseHostMetrics` accepts valid payloads and rejects unknown fields, negative counters, or samples older than 7 days; Linux sampler computes accurate deltas across fixture `/proc` and `/sys/fs/cgroup` trees (including exclusive cgroup CPU subtraction and reboot/counter-reset filtering); macOS/Windows fallback produces valid rollups with `null` Linux-only fields; sender does zero work when `hostMetrics` is `false`; uploader queues, expires after 7 days, backs off on 404/503, and stops on 401.

## Required

- [Opt-in setup](/quest/m0/host-metrics/opt-in-setup.md) - checks `hostMetrics` opt-in before sampling or uploading
- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - produces non-agent `host-runs/` entries included in hourly uploads
- [Cache savings](/quest/m0/host-metrics/cache-savings.md) - produces `cache-savings/` logs and `mbx-cache`/`harmonia` deltas included in hourly uploads
