# [M] Send CLI telemetry and quest land queue events to the ingest server behind QUEST_INGEST_URL

## Goal

When `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` are set, `quest`'s record sender, quota sampler, review recorder, decision uploads, and the `quest land` daemon post to the visibility server's `/ingest/*` endpoints with the static bearer token; when unset, the legacy `login.json` Worker posting and `/forge` stay unchanged until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) removes them.

Non-goals: server-side transcript uploads, `/forge` proxying, or in-app OAuth sign-in.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ static bearer tokens (per-person/host ingest tokens via secrets manager), keeping session transcripts local (no `/transcripts` upload endpoint), and `quest land` emitting queue events to `POST /ingest/queue`. Per the maintainer: `QUEST_INGEST_URL` is required with no default.

The server side landed in [kixel-ai/quest#1177](https://github.com/kixel-ai/quest/pull/1177): `packages/server` serves `POST /ingest/{records,reviews,decisions,quota,heartbeats,queue,ci}`, each taking the body its `packages/core` parser checks (`parseUpload`, `parseReviews`, `parseDecisions`, `parseQuota`, `parseHeartbeat`, `parseQueue`, `parseCi`), with paths and body limits in `packages/core`'s `INGEST`. Each answers 200 `{rows}`, 400 for a malformed body (do not retry), 401 for a refused token (stop, as the legacy 401 does), 413 past its limit, and 502 with `Retry-After` when ClickHouse is down. The token's holder names the host and person, so the server ignores `QuotaUpload.host`. `POST /ingest/host-metrics` is [server-views.md](/quest/m0/host-metrics/server-views.md)'s. The GitHub webhook and CI-sender work this quest used to hold moves to its own quests in [kixel-ai/quest#1183](https://github.com/kixel-ai/quest/pull/1183).

CLI updates (`packages/cli`, strictly additive until cutover so daily releases never break the still-live Cloudflare Worker):

- Read `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` (populated from `bws` in dotfiles; `quest query` already reads `QUEST_INGEST_URL` and `QUEST_QUERY_TOKEN`). When both are set, `send.ts` (records, incidents, heartbeats), `quota.ts`, `review-record.ts`, and `decisions.ts` post to `/ingest/*` (quota with `POST` only) and skip automatic transcript uploads; when unset, preserve existing `login.json` Worker posting unchanged.
- Add a default-off host-wide `decisions` opt-in in `$XDG_CONFIG_HOME/quest/config.json` (configured via `quest setup --decisions` / `--no-decisions`, matching `hostMetrics`) so decision-record uploads (`POST /ingest/decisions`) keep their explicit opt-in consent once `login.json` and `transcripts.ts` are retired (while honoring existing `login.json.transcripts` on the legacy path until cutover).
- Update `land*.ts` (`quest land` daemon) to emit candidate queued/testing/landed/dropped events (`QueueUpload`) to `/ingest/queue` best-effort when `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` are configured, never blocking merges if the visibility server is down.

Tests: additive CLI routing (posting to `/ingest/*` with the bearer token when configured, leaving legacy `login.json` posting intact when `QUEST_INGEST_URL` is unset), `decisions` opt-in gating in `config.json`, and `quest land` event emission that never blocks a merge on a failed post; an end-to-end test posts through the real `packages/server` against ClickHouse.

## Waiting

- Maintainer: Which repositories should automatic record and review uploads include when a host sets its ingest token? The Worker’s `/forge` lists the repositories its GitHub App serves for the signed-in user. The ingest server authenticates the host but provides no equivalent list.
  - Keep the Worker eligibility check through cutover (Recommended) - preserves the existing repository boundary. A host needs its Worker login as well as the ingest token for these two paths.
  - Treat the configured host token as approval for every Quest repository the host works on - allows ingest-only hosts and includes sessions and reviews for repositories outside the App installation.
