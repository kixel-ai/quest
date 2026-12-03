# [M] Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing

## Goal

Once the stateless B2 cache Worker (`packages/cache`) serves `nix.kixel.quest`, `/mbx/credentials`, and `/tasks/*` and the self-hosted ClickHouse visibility server serves `https://kixel.quest` with backfilled data, remove the legacy Cloudflare D1/DO monolith (`packages/web` Worker, 68 D1 migrations, Durable Objects, R2 log replay, DO RPC skew deploy scripts) and all dead `/forge`, `quest login` OAuth, and transcript-upload code from `packages/cli` and `packages/core`.

Non-goals: deleting the frozen R2 `kixel-quest-raw` bucket (keep cold until explicitly retired) or breaking `packages/cache` routes.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ retire the legacy Cloudflare D1/DO `kixel.quest` Worker cleanly after cutover.

- Delete the legacy Cloudflare Worker code (`packages/web` D1/DO/R2/inbox/queue/proxy/short-links/alerts/login modules, `migrations/`, `scripts/deploy.ts`/`skew.ts`/`rollout.ts`, and `vitest-pool-workers` monolith suite).
- Delete `packages/server`'s forwarding of verified GitHub webhook deliveries to the Worker's `/github/webhook`, added by [webhooks.md](/quest/m0/visibility/webhooks.md) to keep the Worker's indexes current until now.
- Remove dead client code in `packages/cli` and `packages/core`: legacy `login.json` Worker posting, `KixelQuestForge` (`/forge` proxy), `quest login`/`logout` OAuth device flow, and `transcripts.ts` upload path (leaving `QUEST_INGEST_URL`/`QUEST_INGEST_TOKEN`/`QUEST_QUERY_TOKEN` and `config.json` `decisions` opt-in as the sole path).
- Replace the repository eligibility check the ingest sender still takes from `GET /forge` before deleting it: decided 2026-12-02 in [kixel-ai/quest#1258](https://github.com/kixel-ai/quest/pull/1258#issuecomment-7350404232), ✅ automatic session records and review posts keep the Worker's `/forge` repository check through cutover, so ingest hosts still need `quest login` for them (rejected: treating a configured `QUEST_INGEST_TOKEN` as approval for every Quest repository on that host). The ingest server authenticates a host but lists no repositories.
- Update root `README.md`, `AGENTS.md`, `RISK.md`, `justfile`, `quest.toml`, and `.github/workflows/` to reflect `packages/cache` (stateless CF Worker) and `packages/server` (self-hosted ClickHouse visibility app).
- Decommission the legacy `kixel-quest` Cloudflare Worker catch-all route on `kixel.quest/*` once the Cloudflare Tunnel route is verified live, leaving `packages/cache` serving `nix.kixel.quest/*`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` so downstream workflows and CLI task-cache callers keep working unbroken.

Tests: `just check` and `just test` pass with zero references to D1, Durable Objects, `/forge`, or `quest login` device flow remaining.

## Waiting

- Maintainer: At Worker retirement, where should repository eligibility for a review upload be enforced? ([issue 1285](https://github.com/kixel-ai/quest/issues/1285))
  - Also enforce it at ingest (Recommended) - the receiver can reject an upload after revocation even if a host cached an earlier check.
  - Use only the replacement CLI check - less receiver work but leaves a race and relies on every sending host.
- Maintainer: In the legacy inbox, sending a note on an action removes the wait. How should this be handled before the inbox is retired? ([issue 1232](https://github.com/kixel-ai/quest/issues/1232))
  - Close with Worker retirement (Recommended) - the approved cutover deletes the only affected UI and avoids a change to its decision format.
  - Fix the live inbox now - keep note-only actions pending until explicitly completed, at the cost of maintaining and testing a short-lived path.
- Host configuration: `https://kixel.quest` serves from the self-hosted NixOS Cloudflare Tunnel behind Cloudflare Access (with Access Bypass on `/webhooks/github`, `/ingest/*`, `/api/query`, `/mbx/*`, and `/tasks/*`), `packages/cache` serves `nix.kixel.quest/*`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` in production, and all hosts use the new static bearer tokens.

## Required

- [R2 backfill into ClickHouse](/quest/m0/visibility/r2-backfill.md) - historical data preserved before decommission
- [Thin visibility web UI](/quest/m0/visibility/ui.md) - dashboards live on `https://kixel.quest`
- [GitHub webhooks](/quest/m0/visibility/webhooks.md) - PR and quest-tree webhooks moved off Cloudflare
- [CI ingest](/quest/m0/visibility/ci-ingest.md) - CI runs, JUnit, and benchmarks posted directly instead of Worker artifact downloads

## Closes

- [#1232](https://github.com/kixel-ai/quest/issues/1232)
