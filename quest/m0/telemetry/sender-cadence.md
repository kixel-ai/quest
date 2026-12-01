# [S] The record sender scans transcripts at most every 15 minutes

## Goal

`quest records sender` runs a records pass, and so `token-max sessions`, at most once every 15 minutes instead of every 60 seconds, cutting its CPU, disk reads, and page cache by roughly 10x on hosts running agents. A queued record reaches Kixel Quest within about 15 minutes of its turn ending. Heartbeats, quota uploads, and record contents are unchanged.

## Plan

Measured 2026-11-30 (`/quest-plan`, `systemctl --user show -p CPUUsageNSec` and the unit's `Consumed` lines on nixos, desktop, and fedora, quest a54b3b0): the sender used 5–23 CPU-minutes an hour per host, and its cgroup peaked at 6–29 GB (almost all page cache; anon stayed around 35 MB). About 89% of that CPU is `token-max`, not bun.

The cause: the `Stop` hook queues a record at every turn end, so the queue is never empty while agents run. Each pass in `sendTo` (`packages/cli/src/send.ts`) then calls `runTokenMax(since)` with `since` set to the *start* of the oldest queued session. That re-reads and re-prices every transcript touched since then. On nixos one such run read 774 MB and took 18 s of wall time and 24 CPU-seconds, for a 9-hour window. The sender repeated it after every 60-second sleep.

- ✅ Coalesce passes to a 15-minute cadence (rejected: 5 minutes, which saves only 3–4x; 60 minutes, which delays dashboards up to an hour). The structural fix, a `token-max sessions` that costs only newly appended bytes, is planned in kixel-ai/token-max. Decided 2026-11-30 (maintainer, `/quest-plan`). Rejected alternatives: coalescing alone, which still re-reads the whole window per pass; the token-max cache alone, which lands nothing until token-max ships; and a token-max `--session` filter, which breaks the lineage and fork resolution that need the other sessions.
- Give the records pass its own 15-minute interval. The quota loop (`runQuota`) keeps its own cadence; it already sends once per UTC clock hour. The first pass still runs at startup.
- Backoff (`backOff` in `send.ts`) is based on the interval, so a failed group's first retry moves from 1 to 15 minutes. Update `quest records sender --help` ("retried after a minute") to match.
- Verify on the real service: over an hour with agents running on each of nixos, desktop, and fedora, record CPU-seconds per hour (`CPUUsageNSec` deltas) and `token-max` runs per hour (at most 4) in the PR beside the figures above.

## Related

- [Sender stop and restart](/quest/m0/telemetry/sender-stop.md) - the other half of the sender's host overhead
- [Host rollups](/quest/m0/host-metrics/host-rollups.md) - its `sender` workload group keeps this cost visible
- [kixel-ai/quest#1100](https://github.com/kixel-ai/quest/pull/1100) - also edits `send.ts`
