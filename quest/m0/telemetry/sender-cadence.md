# [S] The record sender scans transcripts at most every 15 minutes

## Goal

`quest records sender` runs `token-max sessions` at most once every 15 minutes, one scan per pass shared by every destination, instead of every 60 seconds. That cuts its CPU and total disk reads by roughly 10x on hosts running agents. A queued record reaches Kixel Quest within about 15 minutes of its turn ending. Heartbeats, quota uploads, and record contents are unchanged.

## Plan

Measured 2026-11-30 (`/quest-plan`, `systemctl --user show -p CPUUsageNSec` and the unit's `Consumed` lines on the three agent hosts, quest a54b3b0): the sender used 5–23 CPU-minutes an hour per host, and its cgroup peaked at 6–29 GB (almost all page cache; anon stayed around 35 MB). About 89% of that CPU is `token-max`, not bun.

The cause: the `Stop` hook queues a record at every turn end, so the queue is never empty while agents run. Each pass in `sendTo` (`packages/cli/src/send.ts`) then calls `runTokenMax(since)` with `since` set to the *start* of the oldest queued session. That re-reads and re-prices every transcript touched since then. On one host, one such run read 774 MB and took 18 s of wall time and 24 CPU-seconds, for a 9-hour window. The sender repeated it after every 60-second sleep.

- ✅ Coalesce passes to a 15-minute cadence (rejected: 5 minutes, which saves only 3–4x; 60 minutes, which delays dashboards up to an hour). The structural fix, a `token-max sessions` that costs only newly appended bytes, is planned in kixel-ai/token-max. Decided 2026-11-30 (maintainer, `/quest-plan`). Rejected alternatives: coalescing alone, which still re-reads the whole window per pass; the token-max cache alone, which lands nothing until token-max ships; and a `token-max --session` filter, which breaks the lineage and fork resolution that need the other sessions.
- The loop keeps its 60-second tick, so the hourly heartbeat stays on time. Only the records pass is gated, running once 15 minutes have passed since the last one (and at startup). The quota loop (`runQuota`) is unchanged.
- Before each due heartbeat, the sender resolves the queued groups' repositories and serving status and notes their stops (`noteGroup`), without a transcript scan. A session that ended since the last records pass is then still named in that heartbeat. Its record may now arrive after the heartbeat, so `/factory`'s lost-record count (`lost` in `packages/web/src/trends.tsx`) leaves out an unmatched heartbeat session until one records interval plus slack (about 20 minutes) has passed since that heartbeat. The Worker change deploys before the CLI release (decided 2026-11-30, maintainer, `/quest-review` round 3).
- One scan per pass: `sendOnce` runs `deps.sessions` once, from the earliest eligible session start across every destination URL. Each `sendTo` reuses that result, so a host sending to both production and a local Kixel Quest still scans once.
- Backoff (`backOff`) keeps its one-minute base, but a retry runs only on a records pass. Update the cadence in `quest records sender --help` ("then again every … seconds", "retried after a minute"), in README.md ("sends the queue each minute"), and in the failure text's "tried again in N minutes" (`failed` in `sendTo`), which then reports the first scheduled records pass at or after the backoff deadline.
- This plan claims savings in scan count, CPU, and total bytes read only. A single pass still reads the same window, so peak page cache may not fall until the token-max cache lands.
- Verify on the real service: over an hour with agents running on each agent host, record CPU-seconds per hour (`CPUUsageNSec` deltas) and `token-max` runs per hour (at most 4) in the PR, beside the figures above.

## Related

- [Sender stop and restart](/quest/m0/telemetry/sender-stop.md) - the other half of the sender's host overhead
- [Host rollups](/quest/m0/host-metrics/host-rollups.md) - its `sender` workload group keeps this cost visible
- [kixel-ai/quest#1100](https://github.com/kixel-ai/quest/pull/1100) - also edits `send.ts`
