# [L] Push-first ingest server, static bearer/OIDC auth, and payload-only GitHub webhooks

## Goal

A thin Bun/Hono server (`packages/server`, running on the self-hosted NixOS host) ingests all CLI telemetry, CI metrics/JUnit, `quest land` queue events, and payload-only GitHub webhooks directly into ClickHouse with near-zero GitHub API usage, authorized by static bearer tokens and GitHub Actions OIDC instead of device-flow OAuth or GitHub membership polling.

Non-goals: `/forge` GitHub read proxying, periodic 15-minute full-repo reconcile crons, interactive inbox mutations, server-side transcript uploads, or in-app OAuth sign-in.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md):
- ✅ Static bearer tokens (per-person/host ingest tokens via secrets manager) + GitHub Actions OIDC for CI pushes, replacing `quest login` device-flow OAuth and GitHub membership polling (with legacy removal sequenced in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) after cutover).
- ✅ Payload-only GitHub webhooks for PR lifecycle (0 GitHub API calls) + `push`-triggered `quest/` tree fetch on `main` pushes only (one sparse git fetch or single archive/GraphQL query, zero per-repo CI boilerplate).
- ✅ Merge queue (`quest land` daemon on the CI host) emits queue/merge events to `POST /ingest/queue`.
- ✅ Keep session transcripts local on hosts (no `/transcripts` upload endpoint).

Builds on what the schema quest landed in `packages/server`: plain `Bun.serve` routes (`src/main.ts`) migrating ClickHouse on start and serving `/api/query`, the tables and `v_*` views in `migrations/` (add new numbered migrations rather than editing applied ones), and `src/clickhouse.ts`'s `insert`. Map each parsed record onto its table's columns (per-table comments, or `quest query --schema`): a session's routing onto `size`/`model`/`effort`/`arm`/`cohort` and the whole record into `raw`, a review run's `run` as its first round's `harness:session:round` (empty for no rounds), and a breakage's `fix_repository` (the fix's own repository, which may differ from the culprit's `repository`), with `0`/`''` standing for an absent culprit, fix, or incident. Add Hono only if routing outgrows the `routes()` switch.

Server endpoints (`packages/server`, reusing parsers in `packages/core`; all `/webhooks/github`, `/ingest/*`, and `/api/query` paths run under a Cloudflare Access Bypass policy and enforce their own HMAC-SHA256, OIDC, or constant-time static bearer auth):
- `POST /ingest/records` (sessions, routing, breakages, friction)
- `POST /ingest/reviews` (review runs, rounds, findings, outcomes)
- `POST /ingest/decisions` (agent decision records and dispute rulings)
- `POST /ingest/quota` (hourly host GitHub rate-limit samples and request counts)
- `POST /ingest/heartbeats` (host liveness and ended-session completeness check)
- `POST /ingest/host-metrics` (hardware spec, hourly resource rollups, gate runs, cache savings)
- `POST /ingest/ci` (GitHub Actions OIDC or runner bearer token: direct JSON upload of CI run status, `metrics.json` Bencher points, and parsed `junit.xml` failures/flakes, eliminating Worker ZIP artifact downloads)
- `POST /ingest/queue` (`quest land` daemon bearer token: candidate queued/testing/landed/dropped events)
- `POST /webhooks/github` (HMAC-SHA256 verified):
  - `pull_request` & `pull_request_review`: upsert directly from the webhook payload into `pull_events` / `pulls` and parse `## Caused by` lines on merge into `breakages` (0 GitHub API calls).
  - `push` to default branch (`main`): if any commit touched `quest/` (or on initial seed), fetch the `quest/` directory contents at the pushed SHA in one operation (a shallow/sparse git fetch costing 0 REST quota, or a single tarball/GraphQL tree-blob query rather than per-file blob REST calls) and insert a new `quest_snapshots` batch.
  - **Downtime recovery:** on server startup and hourly, list recent GitHub App webhook deliveries (`GET /app/hook/deliveries`, 1 API call/hr when healthy, zero per-repo polling) and redeliver any failed deliveries (`POST /app/hook/deliveries/{delivery_id}/attempts`) so brief home-server or tunnel outages never drop PR state transitions, `## Caused by` breakages, or `main` pushes.
  - Provide a one-shot admin CLI/endpoint (`quest sync-tree <owner/repo>`) to seed initial `quest/` trees and open PRs once per repo without a recurring cron.

CLI updates (`packages/cli`, strictly additive until cutover so daily releases never break the still-live Cloudflare Worker):
- Add opt-in env/config support for `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, and `QUEST_QUERY_TOKEN` (populated from `bws` in dotfiles). When `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` are set, `send.ts`, `quota.ts`, `review-record.ts`, and `decisions.ts` post to `/ingest/*` and skip automatic transcript uploads; when unset, preserve existing `login.json` Worker posting and `/forge` unchanged until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) removes them after cutover.
- Add a default-off host-wide `decisions` opt-in in `$XDG_CONFIG_HOME/quest/config.json` (configured via `quest setup --decisions` / `--no-decisions`, matching `hostMetrics`) so decision-record uploads (`POST /ingest/decisions`) keep their explicit opt-in consent once `login.json` and `transcripts.ts` are retired (while honoring existing `login.json.transcripts` on the legacy path until cutover).
- Update `land*.ts` (`quest land` daemon) to emit queue/merge events to `/ingest/queue` best-effort when `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` are configured (never blocking merges if the visibility server is down).

Tests: integration tests against ClickHouse verify every ingest endpoint, idempotency on retried posts, constant-time bearer + OIDC verification, payload-only PR webhook parsing (0 outbound GitHub calls), single-operation `main`-only `quest/` tree fetch, startup/hourly failed-delivery redelivery, `decisions` opt-in gating in `config.json`, additive CLI routing (leaving legacy `login.json` posting intact when `QUEST_INGEST_URL` is unset), and `quest land` event emission.
