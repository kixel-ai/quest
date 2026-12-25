# [M] Unwedge quest-land restoreHeads, add graceful SIGTERM drain, and harden queue state

## Goal

Prevent a single unrestorable topic branch in `quest-land` from permanently wedging a repository's merge queue, add graceful `SIGTERM`/`SIGINT` shutdown draining, stop short GitHub outages from triggering premature PR handbacks, recover queue telemetry automatically after token rotation, and make daemon JSON state crash-resilient and pruned.

Non-goals: deleting `moveHead()`/`restoreHeads()` for squash landings (kept so GitHub continues marking landed squash PRs as Merged rather than Closed), or changing private systemd unit files (managed in host configuration).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit; `moveHead()`/`restoreHeads()` introduced in [#2185](https://github.com/kixel-ai/quest/pull/2185)): ✅ bound `restoreHeads()` retries (3 confirmed non-transient refusals spaced by `IDLE_DELAY`) then comment + alert on the affected PR, eject only that member, clear `active.landing`, and unblock the rest of the queue (rejected: deleting `moveHead()`/`restoreHeads()` and closing squash PRs as unmerged; keeping the entire repo wedged indefinitely until manual state surgery).

Implementation:

- **Bounded `restoreHeads()` quarantine escape hatch (`packages/land/src/land-queue.ts`)**:
  - Track `restoreRefusals` (with timestamp) per `Head` on `active.landing`, counting only confirmed non-transient push refusals (branch protection/ruleset rejection or permission denial, spaced by `IDLE_DELAY` as `advanceRemovals` does, never burning the limit on rapid 1s/2s `daemonLoop` retries during transient GitHub 5xx or PR-API lag). After 3 confirmed refusals, post a PR comment and operator alert naming the branch, speculative `to` SHA, and expected `from` SHA; eject only that member from the active candidate; clear `active.landing`; and continue landing healthy PRs.
- **Graceful `SIGTERM`/`SIGINT` drain & state-scoped temp dirs (`packages/land/src/bin.ts`, `packages/land/src/land-watch.ts`, `packages/land/src/land-generated.ts`, `packages/land/src/land-regenerate.ts`, `packages/land/src/land-alerts.ts`)**:
  - Move `quest-regenerate-*` temp directories out of shared `tmpdir()` into the daemon's own `state` directory so sibling daemons for other repos/bases can never delete each other's active workspaces.
  - Wire `SIGTERM`/`SIGINT` in `bin.ts` into `daemonLoop`'s `stopped` signal (`land-watch.ts:1423`, currently `undefined`), finishing the current atomic save, terminating any active `[land.generated]` child process group, flushing pending `Alerts.sending`, and cleaning transient `generate-*` / `quest-regenerate-*` / `quest-land-file-<pid>.index` artifacts inside `state` before exit.
  - On startup, reap leftover `generate-*`, `quest-regenerate-*`, and dead-PID `.index` files inside this daemon's own `state` directory only.
- **Outage-aware recovery, live token reload & superseded-PR retry (`packages/land/src/land-recovery.ts`, `packages/land/src/land-events.ts`, `packages/land/src/land-supersede.ts`, `packages/land/src/land-queue.ts`)**:
  - Separate transient GitHub 429/5xx/network errors from PR-level recovery failures in `land-recovery.ts` so a brief GitHub outage does not burn `COLLECTION_ATTEMPTS` and falsely hand a PR back to the author.
  - In `land-events.ts`, re-read `ingestTarget(env)` with backoff after HTTP 401 instead of latching `refused = true` permanently until daemon restart.
  - Keep pending superseded-PR closures in durable state (or retry across passes with bounded attempts) instead of swallowing `closeSuperseded` errors silently after `landing.settled`.
- **Crash-safe state persistence & pruning (`packages/land/src/land-daemon.ts`, `packages/land/src/land-prune.ts`)**:
  - Use UUID temp files + `fsync` of file and parent directory in `save()`, keep a `.prev` backup for critical queue state (`queue.json`), and handle corrupt recoverable caches (`watch.json`, `queue-checks.json`, `runner-health.json`, `red.json`) by warning, quarantining, and rebuilding cleanly instead of boot-looping.
  - Extend `land-prune.ts` to prune aged `carry-*.json`, `generated-*.json`, `recovery-*.json`, and `retry-*.json` files alongside `removal-*.log`.
- **Tests**: unit tests in `packages/land/test/` covering `restoreHeads()` bounded quarantine unblocking subsequent PRs (and transient 5xx/lag not burning the refusal budget), `SIGTERM` graceful drain + state-scoped startup orphan reaping, GitHub 5xx outage not consuming `COLLECTION_ATTEMPTS`, `queueReporter` recovering after `ingest.json` token rotation, `closeSuperseded` retry after transient 5xx, corrupt cache recovery, and state-file pruning.
