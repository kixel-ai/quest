# [M] Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing

## Goal

Once the stateless B2 cache Worker (`packages/cache`) serves `nix.kixel.quest`, `/mbx/credentials`, and `/tasks/*` and the self-hosted ClickHouse visibility server serves `https://kixel.quest` with backfilled data, remove the legacy Cloudflare D1/DO monolith (`packages/web` Worker, 68 D1 migrations, Durable Objects, R2 log replay, DO RPC skew deploy scripts) and all dead `/forge`, `quest login` OAuth, and transcript-upload code from `packages/cli` and `packages/core`.

Non-goals: deleting the frozen R2 `kixel-quest-raw` bucket (keep cold until explicitly retired) or breaking `packages/cache` routes.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ retire the legacy Cloudflare D1/DO `kixel.quest` Worker cleanly after cutover.

- Before removing the Worker’s read surfaces, switch all writers to their successors and stop the repository sweeps from scheduling new collection. Drain pending collection, including queued artifact retries, and wait for their R2 writes to finish. Verify the collection queue is empty and the log heads are fixed before copying the full R2 mirror. Keep replay and reads available, drain Worker replay to the final applicable keys, and snapshot the Worker’s totals and cursors. Run the [backfill parity check](/quest/m0/visibility/r2-backfill.md) against cursor-trimmed comparison copies. Import the full, untrimmed frozen mirror into production ClickHouse and verify completion before decommissioning. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)
- Delete the legacy Cloudflare Worker code (`packages/web` D1/DO/R2/inbox/queue/proxy/short-links/alerts/login modules, `migrations/`, `scripts/deploy.ts`/`skew.ts`/`rollout.ts`, and `vitest-pool-workers` monolith suite).
- Remove dead client code in `packages/cli` and `packages/core`: legacy `login.json` Worker posting, `KixelQuestForge` (`/forge` proxy), `quest login`/`logout` OAuth device flow, and `transcripts.ts` upload path (leaving `QUEST_INGEST_URL`/`QUEST_INGEST_TOKEN`/`QUEST_QUERY_TOKEN`, `$XDG_CONFIG_HOME/quest/ingest.json`, and `config.json` `decisions` opt-in as the sole paths).
- Replace the repository eligibility check the ingest sender still takes from `GET /forge` before deleting it: decided 2026-12-02 in [kixel-ai/quest#1258](https://github.com/kixel-ai/quest/pull/1258#issuecomment-7350404232), ✅ automatic session records and review posts keep the Worker's `/forge` repository check through cutover, so ingest hosts still need `quest login` for them (rejected: treating a configured `QUEST_INGEST_TOKEN` as approval for every Quest repository on that host). The ingest server authenticates a host but lists no repositories.
- Apply the replacement repository eligibility rule at review ingest. A host token authorizes the sender. Verify that revocation between preflight and upload refuses the affected repository before insertion, including retries and outcome references. Preserve existing fork and local-only behavior.
- Keep `platform.yml`'s `kixel-metrics-<os>-<arch>` artifact upload, which its `post` job downloads to run `quest ci post`; only the Worker's reading of it goes.
- Update root `README.md`, `AGENTS.md`, `RISK.md`, `justfile`, `quest.toml`, and `.github/workflows/` to reflect `packages/cache` (stateless CF Worker) and `packages/server` (self-hosted ClickHouse visibility app).
- Before decommissioning, check managed branch requirements for `kixel.quest release`. Move each remaining consumer to its successor and verify landing on that base. Decommission the legacy `kixel-quest` Cloudflare Worker catch-all route on `kixel.quest/*` once the Cloudflare Tunnel route is verified live, leaving `packages/cache` serving `nix.kixel.quest/*`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*`. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

Tests: `just check` and `just test` pass with zero references to D1, Durable Objects, `/forge`, or `quest login` device flow remaining.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Fold review revocation into Worker retirement. Enforce repository eligibility at ingest for uploads, retries, and outcome references so loss of App coverage after preflight takes effect. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Waiting

- Host configuration: `https://kixel.quest` serves from the self-hosted NixOS Cloudflare Tunnel behind Cloudflare Access (with Access Bypass on `/webhooks/github`, `/ingest/*`, `/api/query`, `/mbx/*`, and `/tasks/*`), `packages/cache` serves `nix.kixel.quest/*`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` in production, all hosts use the new static bearer tokens, and scheduled ClickHouse backups to Backblaze B2 are running, since retirement stops the R2 writes and ClickHouse becomes the only durable archive.

## Required

- [R2 backfill into ClickHouse](/quest/m0/visibility/r2-backfill.md) - historical data preserved before decommission
- [GitHub webhooks](/quest/m0/visibility/webhooks.md) - PR and quest-tree webhooks moved off Cloudflare
- [Read ingest and query settings from XDG ingest.json](/quest/m0/visibility/ingest-config.md) - macOS and Windows installed senders need static ingest config before `login.json` is retired

## Closes

- [#1285](https://github.com/kixel-ai/quest/issues/1285)
