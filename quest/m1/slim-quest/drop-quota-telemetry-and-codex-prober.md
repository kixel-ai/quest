# [S] Delete GitHub quota/request telemetry and Codex live-turn hook prober

## Goal

Cut ~1,300 LoC of ancillary CLI instrumentation and live-turn probing by removing the per-request GitHub fetch wrapper, GraphQL point counter, and hourly `/ingest/quota` uploader (`github-requests.ts`, `quota.ts`, `points.ts`) plus the Codex live-turn `--probe` and `unrouted()` RPC flows in `codex-hooks.ts`, while keeping `hold-owners.ts` (`--takeover-ended`) and the read-only `hooks/list` trust check in `quest setup --status` intact so untrusted Codex hooks still fail `--status` (exit 1).

Non-goals: removing `hold-owners.ts` / `--takeover-ended`, removing local provider-quota snapshots (`provider-quota.ts` used by `quest gate admit --probe`), breaking `quest setup --status` detection of untrusted Codex hooks (`docs/agents.md:163-167`), or breaking `packages/server`'s `/ingest/quota` endpoint for older senders (`server-skew`).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet; refined after review caught that `quest setup --status` needs the read-only `hooks/list` trust check to avoid exiting 0 when Codex silently skips untrusted hooks): ✅ delete GitHub quota/request telemetry (`github-requests.ts`, `quota.ts`, `points.ts`, CLI quota upload plumbing) and slim `codex-hooks.ts` to the read-only `hooks/list` trust check (dropping `--probe`, `probe()`, `observe()`, notification watchers, and `unrouted()`) while keeping recently-landed `hold-owners.ts` (rejected: also deleting `hold-owners.ts`; deleting `hooks/list` trust verification from `--status`; keeping all three).

Implementation:

- **Delete GitHub API request & hourly quota telemetry**:
  - Delete `packages/cli/src/pr/github-requests.ts`, `packages/cli/src/telemetry/quota.ts`, `packages/github/src/points.ts`, and `packages/cli/test/quota-send.test.ts`.
  - Remove `attributeGitHubRequests` from `packages/cli/src/main.ts`, `countGitHubRequests` from `packages/cli/src/pr/github.ts`, and `quotaPass` from `packages/cli/src/telemetry/flush.ts`.
  - Keep `packages/protocol/src/quota.ts` and `packages/core/src/subscription-quota.ts` ONLY to the extent `packages/server` still imports them for `/ingest/quota` and `server-skew`; delete any CLI-only exports.
- **Drop Codex live-turn `--probe` and `unrouted()` RPC**:
  - Remove `--probe` from `quest setup` (`packages/cli/src/commands/install.ts`) and delete `probe()`, `observe()`, `describeObservation()`, `probeOk()`, `unrouted()`, `Probe`, `HookRun`, `Observation`, and notification-watcher plumbing from `packages/cli/src/quest/codex-hooks.ts` (~180L removed).
  - Keep the slim read-only `codexHooks` / `listHooks` check so `quest setup --status` still catches untrusted/modified/disabled Codex hooks and exits 1 per `docs/agents.md:163-167`, and replace `unrouted()` in `packages/cli/src/commands/telemetry.ts` (`:156-162`) with a concise static error pointing the user to `quest setup --status` and `/hooks` in Codex.
- **Docs & tests**:
  - Trim `packages/cli/test/codex-hooks.test.ts` to the retained `hooks/list` trust check; update `docs/agents.md`, `docs/telemetry.md`, `packages/cli/test/cli.test.ts`, and `packages/cli/test/hooks.test.ts`.
  - Verification: `just check`, `just test`, and `server-skew` pass.
