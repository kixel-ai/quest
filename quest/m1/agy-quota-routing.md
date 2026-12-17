# [M] Share per-host provider quota headroom across /quest-yolo and local fallbacks

## Goal

Advertise each host's local provider quota headroom through `quest gate admit --probe` so `/quest-yolo` routes work that prefers a host-local account (starting with Antigravity `agy` / `gemini-4-neon`, where participating workstation hosts each sign into a separate Google account with independent weekly quota pools) to hosts with remaining capacity, and so `quest review` and `quest advise` skip an exhausted local `agy` account immediately instead of spending a failed 429 round-trip.

## Plan

Decided 2026-12-17 (maintainer):

- **No shared CLI proxy or credential sync.** ✅ Keep OAuth logins strictly per host and share only read-only quota headroom metadata through a local file (rejected: running a shared CLI proxy API or syncing provider credentials across hosts).
- **Host-side quota poller stays outside Quest.** ✅ Define a generic local JSON snapshot path (`$XDG_STATE_HOME/quest/provider-quota.json`, overridable via `QUEST_PROVIDER_QUOTA_PATH`) that external host tooling writes atomically, rather than coupling Quest to host-specific timers or provider daemons.

Implementation steps:

- **Local quota snapshot & observed-429 cache (`packages/cli/src/provider-quota.ts`):**
  - Read `$XDG_STATE_HOME/quest/provider-quota.json` (default `~/.local/state/quest/provider-quota.json`, override via `QUEST_PROVIDER_QUOTA_PATH`) with schema `{ updatedAt, providers: Record<HarnessName, { remainingPercent, resetsAt?, models?: Record<string, { remainingPercent, resetsAt? }> }> }`.
  - Treat missing, unreadable, malformed, or stale snapshots (`updatedAt` older than a short TTL such as 30 minutes, or `resetsAt` already in the past) as unknown so an absent or stopped poller never blocks a host.
  - Also record live `ReviewLimitError` observations that name an explicit `resetsAt` (harness, model, `resetsAt`, `observedAt`) in a small local state file (e.g. `$XDG_STATE_HOME/quest/provider-quota-observed.json`) so hosts without an external poller still avoid repeating doomed quota-exhausted calls until `resetsAt`, without letting brief unknown-reset throttles block the host.
- **Expose headroom in `quest gate admit --probe` (`packages/cli/src/admission.ts`, `packages/cli/src/main.ts`):**
  - Include an optional `quota` map in `--probe` JSON combining fresh snapshot readings and active observed 429s (omitting expired/unknown entries).
  - Keep `ready` scoped to host compute capacity (memory, CPU pressure, gate backlog) so a host whose `agy` account is exhausted still accepts Codex and Claude tasks.
- **Fast local skip in `quest review` and `quest advise` (`packages/cli/src/review.ts`, `packages/cli/src/advise.ts`):**
  - Before spawning an `agy` turn (backup reviewer, tiebreaker, or advisor), check the fresh local quota state; if the target model/harness is at `0%` with a future `resetsAt` (or within the fresh snapshot/observed window), short-circuit with `ReviewLimitError` (preserving `resetsAt`) so failover to the next model on the ladder is instant instead of paying a sandboxed 429 round-trip.
  - When a live `agy` turn returns a `ReviewLimitError` with an explicit `resetsAt`, persist the observed limit immediately so subsequent turns and `--probe` calls see it.
- **Quota-aware host ranking in `/quest-yolo` (`assets/skills/yolo.md`):**
  - When scheduling work whose lead model prefers `agy` (`Neon` code writers, `advice` quests, and `/quest-review` or `/quest-advice` when local `agy` reports `0%`), prefer compatible hosts whose `--probe` reports fresh `agy` headroom (`remainingPercent > 0`, ranking higher headroom first within eligible compute-ready hosts) before falling back to unknown or `0%` hosts.
  - Keep the combined `run.md` + `yolo.md` skill inline size within Claude Code's 30,000-character limit (`test/skills.test.ts`).
- **Tests and documentation:**
  - Add unit tests for snapshot parsing, staleness and `resetsAt` expiry, observed-429 caching, `--probe` output, instant skip in `review` and `advise`, and `skills.test.ts`.
  - Document the snapshot contract and `--probe` `quota` output in `README.md`.

## Related

- Host-side collector integration: [kixel-ai/dotfiles#1227](https://github.com/kixel-ai/dotfiles/issues/1227) — update host quota timers/LaunchAgents to write `provider-quota.json`.
- [Review outage classification](/quest/m0/review-outage-classification.md) — recognizes additional Antigravity quota-limit message forms in `limit.ts` and `review.ts`.
