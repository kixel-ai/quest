# [XS] Confirm the sender stops promptly on the hosts that stalled

## Goal

A week after a `quest` with the sender's 10 s stop timeout and change-only restart reaches the agent hosts, their journals show no `State 'stop-sigterm' timed out` for `quest-records`, or the cause of any that remains is found and fixed.

## Plan

Two agent workstations hit `stop-sigterm` timeouts (6 in 3 days, about 1 restart in 9) under the 90 s default stop timeout. Each time, the sender kept logging after `Stopping`, though at rest and during passes it catches no SIGTERM, blocks none, and has none pending. Bun's crash dump from one host's SIGABRT showed the main thread idle in `epoll_pwait2`. A restart mid-`token-max` on another host never stalled. One stalled stop also SIGKILLed a Claude Code process (`2.1.325`, `2.1.330`) inside the sender's cgroup, which nothing the sender runs spawns. The cause was not found. The sender still leaves SIGTERM's default action, as it did when it stalled, so the 10 s stop timeout and the fewer restarts may only mask it.

- Read each host's `journalctl --user -u quest-records` for `timed out` since the rollout. A stall now ends after 10 s with SIGKILL instead of 90 s. Count the `Stopping` lines too: an unchanged install no longer restarts the sender, so a host with no stops tells nothing, and needs restarts (such as mid-`token-max`, as the PR measured) before it counts.
- If one recurs, capture the stopping process's per-thread `SigBlk`/`SigPnd`/`ShdPnd`, `SigCgt`, `wchan`, children, and cgroup members just after `Stopping`, with the observer script in [kixel-ai/quest#1139](https://github.com/kixel-ai/quest/pull/1139)'s description, and fix the cause.

## Waiting

- Maintainer: The stall never reproduced on demand, so the 10 s stop timeout and change-only restart shipped without a confirmed cause. Is confirming after rollout enough?
  - Confirm after rollout (Recommended) - a stall now ends at the 10 s SIGKILL, which loses only the sender's idempotent pass (though, as in the stall above, it also kills anything else in the sender's cgroup), and a recurrence gets captured here
  - Keep investigating first - find the cause on the stalled hosts before relying on the timeout

## Scheduled

- 2026-12-08 - a week of hourly restarts on the new sender
