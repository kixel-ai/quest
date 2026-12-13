# [XS] Per-source staleness windows for host gate runs and cache savings

## Goal

Settle how `host_gate_runs` and `cache_savings` freshness is judged, the one part of the stream freshness plan [kixel-ai/quest#1969](https://github.com/kixel-ai/quest/pull/1969) left open. The plan asked for per-source staleness windows in `packages/server/src/health.ts` that match flush-on-stop/hourly hosts. #1969 instead reports a silent host stream as `quiet`, because hosts flush only while gates run, and it leaves per-host liveness to heartbeats in `ui_host_coverage`.

## Plan

- If windows are picked: add them to `classify` in `packages/server/src/health.ts`, which already applies the queue stall window, so `/api/health`'s `streams` check, Overview's gaps, and Sources agree. Test a stream that goes silent past its window while its host still sends heartbeats.
- If quiet is kept: delete this quest and close the issue.

## Waiting

- Maintainer: should `host_gate_runs` and `cache_savings` go stale after a per-source window, or stay `quiet` when silent?
  - Keep quiet (Recommended) - hosts flush only while gates run, so any window marks idle nights stale; heartbeats already flag a dead host
  - Add windows (about 2 hours) - catches a sender that dies while its host keeps running gates, at the cost of stale items on Overview whenever hosts sit idle
  - Stale only while the host is active - flags a silent stream only when the same host's heartbeats or sessions show work, which needs a per-host join in the view

## Closes

- [#1916](https://github.com/kixel-ai/quest/issues/1916)

## Related

- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - wire/table contraction scheduled for `2027-01-11`
