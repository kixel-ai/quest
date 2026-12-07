# [M] Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing

## Goal

Once the stateless B2 cache Worker (`packages/cache`) serves `nix.kixel.quest`, `/mbx/credentials`, and `/tasks/*` and the self-hosted ClickHouse visibility server serves `https://kixel.quest` with backfilled data, remove the legacy Cloudflare D1/DO monolith (`packages/web` Worker, 68 D1 migrations, Durable Objects, R2 log replay, DO RPC skew deploy scripts) and all dead `/forge`, `quest login` OAuth, and transcript-upload code from `packages/cli` and `packages/core`.

Non-goals: deleting the frozen R2 `kixel-quest-raw` bucket (keep cold until explicitly retired) or breaking `packages/cache` routes.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ retire the legacy Cloudflare D1/DO `kixel.quest` Worker cleanly after cutover.

- Before removing the Worker’s read surfaces, switch all writers to their successors and stop the repository sweeps from scheduling new collection. Drain pending collection, including queued artifact retries, and wait for their R2 writes to finish. Verify the collection queue is empty and the log heads are fixed before copying the full R2 mirror. Keep replay and reads available, drain Worker replay to the final applicable keys, and snapshot the Worker’s totals and cursors. Run the [backfill parity check](/quest/m0/visibility/r2-backfill.md) against cursor-trimmed comparison copies. Decided 2026-12-07 (maintainer, /quest-run): ✅ this freeze is where the Worker's authoritative totals come from and where parity runs (rejected: a one-off Worker read route now; skipping parity). Take the mirror (`aws s3 sync s3://kixel-quest-raw/log/ <mirror>/log/`) and the snapshot together, with the repository list from `wrangler d1 execute kixel-quest --remote --json --command 'SELECT id FROM repositories' | jq '.[0].results[].id' > repositories.txt`. Truncate a comparison copy of each log at the key the snapshot's replay reached (D1's `raw_cursors` for what D1 derives, each repository object's cursor for the rest); each object replays the shared posts log to its own cursor, so compare its posted totals per repository against the posts log cut there. Import the copy with `bun src/backfill.ts --dir <copy> --admit repositories.txt` into a throwaway ClickHouse and compare its printed totals with the snapshot. The breakage total counts `v_breakages`, which can differ from the Worker's rows: it folds a no-incident copy into the incident that chose its culprit and fix where the Worker kept both, and keeps one as its own row where the Worker deleted it but a later fix took the incident over; reconcile by culprit and fix. Record session count and API spend, and merged PR, breakage, review run, benchmark series, and CI run counts in the PR. `moq-dev/moq` fails to read in the Worker (32 MiB RPC limit), so drain its object first or treat its totals as stale. D1 alone cannot be the Worker's side, since its `session_records` and `repository/<id>` cursors stand at the pre-takeover seed. Import the full, untrimmed frozen mirror into production ClickHouse and verify completion before decommissioning. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)
- Delete the legacy Cloudflare Worker code (`packages/web` D1/DO/R2/inbox/queue/proxy/short-links/alerts/login modules, `migrations/`, `scripts/deploy.ts`/`skew.ts`/`rollout.ts`, and `vitest-pool-workers` monolith suite).
- Remove dead client code in `packages/cli` and `packages/core`: legacy `login.json` Worker posting, `KixelQuestForge` (`/forge` proxy), `quest login`/`logout` OAuth device flow, and `transcripts.ts` upload path (leaving `QUEST_INGEST_URL`/`QUEST_INGEST_TOKEN`/`QUEST_QUERY_TOKEN` and `config.json` `decisions` opt-in as the sole path).
- Replace the repository eligibility check the ingest sender and review recorder still take from `GET /forge` before deleting it. Decided 2026-12-02 in [kixel-ai/quest#1258](https://github.com/kixel-ai/quest/pull/1258#issuecomment-7350404232) and settled 2026-12-06 (maintainer, `/quest-plan`): ✅ add `GET /ingest/repositories` on `packages/server` (authenticated by `QUEST_INGEST_TOKEN`, backed by ClickHouse's installed/indexed repositories) for CLI preflight so hosts avoid running `token-max` on uncovered repositories, and enforce the same eligibility server-side on `POST /ingest/records` and `POST /ingest/reviews` (rejected: server-side refusal with no preflight endpoint; treating a configured `QUEST_INGEST_TOKEN` as approval for every repository on that host).
- Verify that revocation between preflight and upload refuses the affected repository before insertion on `POST /ingest/records` and `POST /ingest/reviews`, including retries and outcome references. Preserve existing fork and local-only behavior.
- Stop investing in legacy `packages/web`: decided 2026-12-06 (maintainer, `/quest-plan`), ✅ closed draft [kixel-ai/quest#1456](https://github.com/kixel-ai/quest/pull/1456) (tracking the Backlog table for `packages/server` post-cutover in [kixel-ai/quest#1516](https://github.com/kixel-ai/quest/issues/1516)) and closed legacy Worker issues [kixel-ai/quest#1475](https://github.com/kixel-ai/quest/issues/1475) and [kixel-ai/quest#1476](https://github.com/kixel-ai/quest/issues/1476) as superseded by retirement (rejected: porting the Backlog table ahead of cutover; keeping legacy Worker PR/issues open).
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
- [Read ingest and query settings from config files on every OS](/quest/m0/visibility/ingest-config-file.md) - macOS and Windows senders off legacy Worker before deletion

## Closes

- [#1285](https://github.com/kixel-ai/quest/issues/1285)
