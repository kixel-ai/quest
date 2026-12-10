# [S] Flush 5-minute host rollups in quest records sender

## Goal

Update `quest records sender` (`packages/cli/src/host-metrics.ts`) to flush 5-minute host-metric rollups every 5 minutes instead of waiting for UTC clock-hour rollover, so fleet CPU, RAM, PSI, and disk-write spikes appear on `kixel.quest` within 5 minutes.

Non-goals: extracting host sampling into a separate daemon, changing `quest setup` consent flags, or adding host-specific `quest-land` / CI runner cgroup prefixes to `classifyCgroup` (those stay in `telemetry.cgroupGroups` per `packages/core/src/core/host-metrics.ts`'s contract, tracked in [kixel-ai/dotfiles#838](https://github.com/kixel-ai/dotfiles/issues/838)).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Keep host sampling inside `quest records sender` (`packages/cli/src/host-metrics.ts`), flushing 5-minute rollups every 5 minutes (keeping 60-second sampling and `CACHE_INTERVAL = 24h` for expensive `nixStoreBytes` scans so flush overhead stays negligible) (rejected: keeping 60-minute hourly flushes; building a separate host-metrics daemon).
- ✅ Rely on host-configured `telemetry.cgroupGroups` ([kixel-ai/dotfiles#838](https://github.com/kixel-ai/dotfiles/issues/838)) for `ci` and `land` cgroup prefixes rather than hardcoding host-specific unit names in `classifyCgroup`.
- Adjust `HOST_METRICS_LIMITS` / queued upload batch sizes if needed so a week-long outage buffer holds 5-minute rollups cleanly without hitting request size limits, and drop the `Unsent` guard on 5-minute rollups in `packages/server/test/wire.ts` once the server wait clears.

Tests: unit tests in `test/host-metrics.test.ts` verifying 5-minute bucket boundaries, flush cadence, and queue/backoff bounds across outages.

## Waiting

- Host configuration: deploy the `packages/server` revision carrying [Support 5-minute fleet host-metrics buckets in ClickHouse and Grafana](/quest/m0/queue-visibility/fleet-host-metrics-server.md) and apply its ClickHouse migration on the visibility server host before merging this sender change (`server-skew`). Check with `quest query "SELECT name FROM system.columns WHERE database = 'quest' AND table = 'host_metrics' AND name = 'bucket_seconds'"`.

## Required

- [Support 5-minute fleet host-metrics buckets in ClickHouse and Grafana](/quest/m0/queue-visibility/fleet-host-metrics-server.md) - server parser, ClickHouse schema, and Grafana views accepting 5-minute rollups
