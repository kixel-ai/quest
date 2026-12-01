# [M] The record sender stops within seconds, and install restarts it only on change

## Goal

`systemctl --user stop`/`restart quest-records` (and launchd's `bootout`) returns within a few seconds even mid-pass, because the sender exits on SIGTERM. `quest records install` restarts the service only when its definition or the `quest` build it runs changed, so an hourly host-configuration rerun neither waits on nor interrupts the sender when nothing changed.

## Plan

Measured 2026-11-30 (`/quest-plan`): the maintainer's host configuration reruns `quest records install` hourly, and `installSender` (`packages/cli/src/service.ts`) always runs `systemctl --user restart`. On one workstation, 3 of the restarts in 26 hours hit `State 'stop-sigterm' timed out` and SIGKILL after the default 90 s. Each time the sender kept working after SIGTERM: it logged `sent … records` 3–14 s after `Stopping`, then ran the next pass's `token-max` until killed. I couldn't reproduce the mechanism in isolation. Bun 1.4.4 exits on SIGTERM even mid-`spawnSync`, `token-max` exits within 0.9 s of SIGTERM, and the sender registers no SIGTERM handler (its `SigCgt` lacks SIGTERM). The other two agent hosts stopped instantly in the same window.

- ✅ All three fixes (rejected: signal handling only, which keeps the hourly restart; skip-restart only, which leaves the stall for every upgrade). Decided 2026-11-30 (maintainer, `/quest-plan`):
  1. Reproduce the stall on the affected workstation first: restart mid-pass and capture the sender's signal state and stack. Fix the cause, not a timeout. Then the sender handles SIGTERM/SIGINT itself: abort the in-flight pass, including its fetches, kill the `token-max` child, and exit 0 within about a second. Every pass is idempotent (a record replaces its earlier copy, and the queue stays on disk), so abandoning one loses nothing. Replace `spawnSync` with an async spawn in its own process group, so the event loop can take the signal. `runTokenMax` and `SendDependencies.sessions` become async and take an `AbortSignal` for every caller, `quest usage` included, so one runner remains.
  2. `serviceDefinition` writes `TimeoutStopSec=10` (and launchd `ExitTimeOut` 10), so a regression fails fast and loud instead of stalling installs for 90 s.
  3. `installSender` restarts only when the written definition differs from the one on disk, or when the build identity of the `quest` on PATH differs from the one the running sender started from. The sender records a content hash of its resolved entry script beside `sender.pid` at startup. A realpath alone misses the installer's in-place replace (`scripts/installer.sh`) and `bun run build` in place. Otherwise it runs `enable` plus `start`, which is a no-op while the service runs. On launchd, it skips the `bootout`/`bootstrap` cycle the same way. An install from a shell with a different PATH still rewrites the definition and restarts. That's accepted: the hourly rerun always passes the same fixed PATH.
- Verify on the real surface: `time systemctl --user restart quest-records` during a `token-max` run on the affected workstation finishes in under 2 s, and an hourly configuration rerun with nothing changed logs no `Stopping` line for the sender. Record both in the PR.

## Related

- [Sender cadence](/quest/m0/telemetry/sender-cadence.md) - the other half of the sender's host overhead
- [kixel-ai/quest#1100](https://github.com/kixel-ai/quest/pull/1100) - also edits `send.ts`
