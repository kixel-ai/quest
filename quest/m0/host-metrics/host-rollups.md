# [M] Collect hardware specs and hourly host resource rollups in quest records sender

## Goal

Define the shared `HostMetricsUpload` wire schema (`HostSpec`, `HostRollup`, `HostGateRun`, `HostAdmitWait`, `CacheSavingsSummary`, and `CacheScrapeDelta`) in `src/core/`, add an opt-in 60-second in-process host sampler to `quest records sender` that rolls CPU, cgroup workload groups (classifying only cgroups Quest creates or systemd standards by default, plus optional user-configured slice prefixes), RAM/swap/OOM, PSI stalls, disk/I/O, network RX/TX bytes, active gate/agent slots, and cheap disk/cache stats (no recursive directory walks) into compact hourly buckets with zero subprocesses on Linux (and best-effort OS stats on macOS/Windows), and queue hourly uploads (draining `$XDG_STATE_HOME/quest/host-runs/` and `cache-savings/`, skipping stale entries older than 7 days) to `POST /host-metrics` with 7-day expiry and backoff.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ collect the full core resource set (hardware spec, CPU + cgroup groups, RAM/swap/OOM, PSI stalls, disk/IO, network RX/TX bytes) plus opted-in gate runs, pre-launch admission waits, and cache savings strictly under the host-wide `hostMetrics` opt-in (local-Worker tests isolate via `XDG_CONFIG_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME`), skipping Linux RAPL power for now.

Implementation guidance (agent's choices, revisit if needed):

- **Core wire schema (`src/core/host-metrics.ts`, exported from `src/core/index.ts`):**
  - Follow `src/core/quota.ts`'s strict parser pattern (`parseHostMetrics(value, now)`): exact fields, bounded array/string limits, 7-day max sample age, no arbitrary command arguments or paths that could leak secrets.
  - `HostSpec`: `{ host, os, arch, cpuModel, physicalCores, logicalCores, memTotalBytes, diskTotalBytes, isBattery }`.
  - Fixed workload group enum defined directly in `src/core/host-metrics.ts`: `["gated", "worktree", "nix", "sender", "agents", "ci", "land", "other"]`.
  - Self-contained Linux cgroup v2 path classification (first match wins, implemented directly here):
    1. User-configured slice/unit prefixes from `config.json` `telemetry.cgroupGroups` (optional map of group name in `["land", "ci", "agents", "nix"]` to cgroup path prefixes, so hosts running dedicated CI, land, Nix-build, or agent slices get exact attribution without hardcoding any host's layout).
    2. Built-in defaults matching only cgroups Quest actually creates or standard systemd units:
       - `gated`: path contains `/quest-gate-` or equals the user manager's `background.slice`
       - `worktree`: path contains `/quest-worktree-`
       - `nix`: path ends with `/nix-daemon.service`
       - `sender`: the sampler's own cgroup (read from `/proc/self/cgroup`, since it runs inside the sender), else a path ending with `/quest-records.service`, so the record sender itself, so its own cost per host and hour shows on `/factory` and a regression like the 5–23 CPU-minutes an hour measured on 2026-11-30 is caught (decided 2026-11-30, maintainer, `/quest-plan`; rejected: leaving it in `other` with no automated signal)
       - `other`: all remaining cgroups
    - Omit empty unconfigured optional groups (`agents`, `ci`, `land`) from a host's rollup when zero prefixes are configured and no matching cgroup exists, so `/factory` does not show misleading 0% buckets on default contributor hosts.
  - `HostRollup` (one hourly bucket `[start, end]`):
    - `samples`: count of 60s ticks inside the bucket.
    - `cpu`: `{ userMs, systemMs, iowaitMs, idleMs, stealMs, load1mMean, load1mMax }` plus `groups` keyed by the fixed workload group enum with `{ cpuMs, memMeanBytes, memMaxBytes, ioReadBytes, ioWriteBytes, psiCpuSomeMs, psiCpuFullMs, psiMemSomeMs, psiMemFullMs, psiIoSomeMs, psiIoFullMs }`.
    - `memory`: `{ usedMeanBytes, usedP95Bytes, usedMaxBytes, availMinBytes, swapUsedMaxBytes, majorFaults, oomKills }`.
    - `psi`: host-wide cumulative `total` ms deltas for `cpuSome`, `cpuFull`, `memSome`, `memFull`, `ioSome`, `ioFull`.
    - `disk`: `{ freeMinBytes, totalBytes, readBytes, writeBytes, ioTimeMs, caches: { questTasksBytes, nixStoreBytes } }`. Do **not** recursively walk `/nix/store`, `/var/cache/mbx`, or `.worktrees/`: `freeMinBytes`/`totalBytes` come from `statfs`, `questTasksBytes` comes from a flat `readdir` + `stat` of the single bounded `$XDG_CACHE_HOME/quest/tasks` directory (no subdirectories, refreshed at most once per 24h, `null` when absent), and `nixStoreBytes` comes from an optional read-only SQLite `SELECT SUM(narSize) FROM ValidPaths` on `/nix/var/nix/db/db.sqlite` via `bun:sqlite` (zero subprocesses, no directory walk, `null` when absent or unreadable).
    - `network`: `{ overlayRxBytes, overlayTxBytes, physicalRxBytes, physicalTxBytes, rxDrops, txDrops }` (from `/proc/net/dev`, skipping loopback `lo`, splitting tunnel/overlay interfaces like `tailscale*`/`wg*`/`utun*` from physical NICs).
    - `slots`: `{ activeAgentsMax, activeGatesMax, queuedGatesMax }`.
  - `HostMetricsUpload`: `{ host, at, spec, rollups, gateRuns, admitWaits, cacheSavings, cacheScrapes }`.
- **In-process sampler and uploader (`src/cli/host-metrics.ts`, wired into `quest records sender` in `src/cli/main.ts`):**
  - Check `hostMetricsEnabled(env)` on each pass before sampling, draining, or retrying queued files. If `hostMetrics` is `false`, do zero work and clear `$XDG_STATE_HOME/quest/records/host-metrics` (and `quest setup --no-host-metrics` already clears `records/host-metrics`, `host-runs`, and `cache-savings` immediately even when the sender is stopped).
  - Queue completed hourly payloads under `$XDG_STATE_HOME/quest/records/host-metrics/<url-hash>/pending/` (keyed by `digest(kixelUrl(env))`, matching `src/cli/quota.ts`), draining top-level `$XDG_STATE_HOME/quest/host-runs/YYYY-MM-DD.jsonl` (ignoring subdirectories such as `host-runs/exits/`, which `server-views` uses for `ShellCall.exit` sidecar lookups) and `$XDG_STATE_HOME/quest/cache-savings/YYYY-MM-DD.jsonl` via persistent cursors plus hourly configured cache `/metrics` deltas. When draining cursors, skip entries older than 7 days before building `HostMetricsUpload` so a >7-day sender outage never causes `parseHostMetrics` to reject fresh hourly rollups or stall the cursor.
  - On Linux, sample every 60 seconds using pure `readFileSync` of `/proc/stat`, `/proc/meminfo`, `/proc/vmstat`, `/proc/pressure/{cpu,memory,io}`, `/proc/diskstats`, `/proc/net/dev`, and `/sys/fs/cgroup` group files (computing exclusive cgroup CPU = cgroup minus measured child groups so short-lived scopes roll up into their parent slice, and dropping reboot-spanning intervals when `/proc/stat` `btime` advances).
  - On macOS/Windows, sample OS-level CPU/RAM/loadavg/disk/network best-effort without heavy subprocesses, setting Linux-only fields (`psi`, cgroup `groups`) to `null`.
  - Expire queued payloads older than 7 days, apply `Retry-After` / exponential backoff on 5xx, 404 (while `POST /host-metrics` is not yet deployed), or network errors, and stop on 401 (matching `src/cli/quota.ts`).

Tests: `parseHostMetrics` accepts valid payloads and rejects unknown fields, negative counters, invalid group/command/recipe names, or samples older than 7 days; Linux sampler computes accurate deltas across fixture `/proc` and `/sys/fs/cgroup` trees (including exclusive cgroup CPU subtraction, reboot/counter-reset filtering, built-in `gated`/`worktree`/`nix`/`sender`/`other` classification (the sampler's own cgroup and the unit suffix both landing in `sender`), optional `cgroupGroups` prefixes, and cheap `statfs`/flat `questTasksBytes`/read-only SQLite `nixStoreBytes` stats with zero recursive tree walks); macOS/Windows fallback produces valid rollups with `null` Linux-only fields; draining top-level `host-runs/YYYY-MM-DD.jsonl` and `cache-savings/YYYY-MM-DD.jsonl` ignores subdirectories such as `host-runs/exits/` and skips entries older than 7 days without stalling cursors or rejecting fresh rollups; sender does zero sampling/uploading and clears pending uploads when `hostMetrics` is `false`; uploader queues, expires after 7 days, backs off on 404/503, and stops on 401.

## Required

- [Command resource capture](/quest/m0/host-metrics/command-resources.md) - produces `host-runs/` gate runs and pre-launch `agent-admit` waits
- [Cache savings](/quest/m0/host-metrics/cache-savings.md) - produces `cache-savings/` logs and configured cache `/metrics` deltas
