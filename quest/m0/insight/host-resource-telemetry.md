# [M] Collect and audit host CPU, memory, disk, and shell CPU trends

## Goal

Extend `POST /heartbeats` (and `quest`'s periodic host sender in the monorepo) to record per-host resource snapshots (CPU utilization %, core count, load average, memory/swap usage, disk free and cache size, and active agent slots) into the immutable R2 raw log and compact hourly/daily rollups, extract and aggregate already-stored non-shared `shell[].cpu` alongside `gated[].cpu` without double-counting overlapping cgroups, and surface distilled per-host resource trends and saturation anomalies so the operator can audit and optimize compute bottlenecks over time.

Non-goals: GPU metrics, Prometheus/Netdata sidecars, or full remote job execution (covered by [Hosts](/quest/m1/host.md), which reuses this rollup schema).

## Plan

Found by the 2026-11-29 telemetry audit:

- `/heartbeats` currently sends only `{ ended: [{ repository, harness, session }] }` with zero CPU, memory, disk, or slot telemetry.
- `shell[].cpu` and `shell[].shared` are already collected by `quest` and stored verbatim inside `session_records.record` JSON, but never extracted, aggregated, or displayed anywhere.
- `host/gate-*` metrics existed only inside per-repo `workflow_points` with no per-host CPU/wait trend view.

Changes:

- Extend the shared heartbeat schema in `packages/core` with an optional `resources` payload (`cpuPct`, `cores`, `load1m`, `memUsedBytes`, `memTotalBytes`, `diskFreeBytes`, `diskTotalBytes`, `cacheBytes`, `activeSlots`), collected cheaply by `packages/cli` on Linux and macOS without spawning heavy subprocesses.
- Ingest host resource snapshots in `packages/web` into R2 raw logs and compact hourly/daily per-host rollup rows (no unbounded raw sample scans on page load).
- **Count shared shell CPU once per cgroup:** when parent and sub-agent shell calls overlap in one cgroup (`packages/cli/src/calls.ts`), existing records write the same cgroup CPU total into both sessions with `shared: true`. Exclude historical `shared: true` shell groups from attributed host CPU totals during `POST /records` derivation and `just rebuild`, and update the monorepo sender to emit one measured CPU total per cgroup (keyed by cgroup/group ID or emitted only by the cgroup owner).
- Add a distilled host resource trend summary (CPU, RAM, disk headroom, gate wait vs run CPU-hours, and saturation warnings) to the Ops/Stats view, with raw per-host breakdowns behind a drill-down.

Tests: heartbeat uploads with and without `resources` validate cleanly (backwards-compatible with older `quest` binaries) and survive `just rebuild`; non-shared `shell[].cpu` and `gated[].cpu` roll up accurately per host while historical `shared: true` groups are excluded from totals and new overlapping cgroups count once; disk/memory saturation alerts trigger at configured thresholds without scanning raw session JSON at render time.

## Parked

- until [server views](/quest/m0/host-metrics/server-views.md) ships and removes this quest - the [consent-gated host metrics epic](/quest/m0/host-metrics/README.md) supersedes heartbeat resource uploads.
