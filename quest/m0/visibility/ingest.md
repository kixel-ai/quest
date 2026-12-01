# [L] Push-first ingest server, static bearer/OIDC auth, and payload-only GitHub webhooks

## Goal

A thin Bun/Hono server (`packages/server`, running on the self-hosted NixOS host) ingests all CLI telemetry, CI metrics/JUnit, `quest land` queue events, and payload-only GitHub webhooks directly into ClickHouse with near-zero GitHub API usage, authorized by static bearer tokens and GitHub Actions OIDC instead of device-flow OAuth or GitHub membership polling.

Non-goals: `/forge` GitHub read proxying, periodic 15-minute full-repo reconcile crons, interactive inbox mutations, server-side transcript uploads, or in-app OAuth sign-in.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md):
- ✅ Static bearer tokens (per-person/host ingest tokens via secrets manager) + GitHub Actions OIDC for CI pushes, deleting `quest login` device-flow OAuth and GitHub membership polling.
- ✅ Payload-only GitHub webhooks for PR lifecycle (0 GitHub API calls) + `push`-triggered `quest/` tree fetch on `main` pushes only (~1–2 API calls per merge, zero per-repo CI boilerplate).
- ✅ Merge queue (`quest land` daemon on the CI host) emits queue/merge events to `POST /ingest/queue`.
- ✅ Keep session transcripts local on hosts (no `/transcripts` upload endpoint).

Server endpoints (`packages/server`, reusing parsers in `packages/core`):
- `POST /ingest/records` (sessions, routing, breakages, friction)
- `POST /ingest/reviews` (review runs, rounds, findings, outcomes)
- `POST /ingest/decisions` (agent decision records and dispute rulings)
- `POST /ingest/quota` (hourly host GitHub rate-limit samples and request counts)
- `POST /ingest/heartbeats` (host liveness and ended-session completeness check)
- `POST /ingest/host-metrics` (hardware spec, hourly resource rollups, gate runs, cache savings)
- `POST /ingest/ci` (GitHub Actions OIDC or runner bearer token: direct JSON upload of CI run status, `metrics.json` Bencher points, and parsed `junit.xml` failures/flakes — eliminating Worker ZIP artifact downloads)
- `POST /ingest/queue` (`quest land` daemon bearer token: candidate queued/testing/landed/dropped events)
- `POST /webhooks/github` (HMAC-SHA256 verified):
  - `pull_request` & `pull_request_review`: upsert directly from the webhook payload into `pull_events` / `pulls` and parse `## Caused by` lines on merge into `breakages` — **0 GitHub API calls**.
  - `push` to default branch (`main`): if any commit touched `quest/` (or on initial seed), fetch only the `quest/` tree via GitHub API (1–2 calls, using a single repo-read token) and insert a new `quest_snapshots` batch.
  - Provide a one-shot admin CLI/endpoint (`quest sync-tree <owner/repo>`) to seed initial `quest/` trees and open PRs once per repo without a recurring cron.

CLI updates (`packages/cli`):
- Configure ingest URL and static bearer token via env/config (`QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, `QUEST_QUERY_TOKEN` — populated from `bws` in dotfiles), replacing `quest login` OAuth device flow.
- Update `send.ts`, `quota.ts`, `review-record.ts`, and `decisions.ts` to post to the new ingest endpoints, drop automatic transcript uploads, and remove `/forge` proxy usage (read GitHub directly with the local token where needed).
- Update `land*.ts` (`quest land` daemon) to emit queue/merge events to `/ingest/queue` best-effort (never blocking merges if the visibility server is down).

Tests: integration tests against ClickHouse verify every ingest endpoint, idempotency on retried posts, constant-time bearer + OIDC verification, payload-only PR webhook parsing (0 outbound GitHub calls), `main`-only `quest/` tree fetch, and `quest land` event emission.

## Required

- [ClickHouse schema and views](/quest/m0/visibility/schema.md) - target tables and views written by ingest
