# [S] The record sender scans transcripts at most every 15 minutes

## Goal

`quest records sender` runs records passes at most every 15 minutes, with up to one `token-max sessions` scan per destination per pass. The lower cadence reduces CPU and total disk reads on hosts running agents. A queued record reaches Kixel Quest within about 15 minutes of its turn ending. Heartbeats arrive every 45 to 60 minutes. Quota uploads and record contents are unchanged.

## Plan

Measured 2026-11-30 (`/quest-plan`, `systemctl --user show -p CPUUsageNSec` and the unit's `Consumed` lines on the three agent hosts, quest a54b3b0): the sender used 5–23 CPU-minutes an hour per host, and its cgroup peaked at 6–29 GB (almost all page cache; anon stayed around 35 MB). About 89% of that CPU is `token-max`, not bun.

The cause: the `Stop` hook queues a record at every turn end, so the queue is never empty while agents run. Each pass in `sendTo` (`packages/cli/src/send.ts`) then calls `runTokenMax(since)` with `since` set to the *start* of the oldest queued session. That re-reads and re-prices every transcript touched since then. On one host, one such run read 774 MB and took 18 s of wall time and 24 CPU-seconds, for a 9-hour window. The sender repeated it after every 60-second sleep.

- ✅ Coalesce passes to a 15-minute cadence (rejected: 5 minutes, which saves only 3–4x; 60 minutes, which delays dashboards up to an hour). The structural fix, a `token-max sessions` that costs only newly appended bytes, is planned in kixel-ai/token-max. Decided 2026-11-30 (maintainer, `/quest-plan`). Rejected alternatives: coalescing alone, which still re-reads the whole window per pass; the token-max cache alone, which lands nothing until token-max ships; and a `token-max --session` filter, which breaks the lineage and fork resolution that need the other sessions.
- The loop keeps its 60-second tick for heartbeat checks and retries. Only the records pass is gated, running once 15 minutes have passed since the last one and at startup. The quota loop (`runQuota`) is unchanged.
- The heartbeat is sent right after a records pass when its hourly deadline falls within the next records interval. The pass names its served stops and attempts their uploads before the heartbeat. The minute tick still sends a due heartbeat and retries a failed one. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1138#issuecomment-7317454447)
- Each destination URL scans once from its earliest eligible session start. This preserves each destination's totals for resumed sessions. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1138#issuecomment-7318085200)
- Backoff (`backOff`) keeps its one-minute base, with retries on records passes. When a scan fails, the groups that set its cutoff sit out the next pass so the destination can scan a narrower window. The failure notice reports the first scheduled pass at or after the backoff deadline.
- This plan claims savings in scan count, CPU, and total bytes read only. A single pass still reads the same window, so peak page cache may not fall until the token-max cache lands.
- Verify on the real service: over an hour with agents running on each agent host, record CPU-seconds per hour (`CPUUsageNSec` deltas) and `token-max` runs per hour (at most 4 per destination) in the PR, beside the figures above.

## Related

- [Host rollups](/quest/m0/host-metrics/host-rollups.md) - its `sender` workload group keeps this cost visible
- [kixel-ai/quest#1100](https://github.com/kixel-ai/quest/pull/1100) - also edits `send.ts`
