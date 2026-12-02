# [M] Payload-only GitHub webhooks, main-push quest-tree snapshots, and failed-delivery redelivery

## Goal

`POST /webhooks/github` in `packages/server` (HMAC-SHA256 verified) keeps ClickHouse's `pulls`, `pull_events`, `breakages`, `quest_trees`, and `quest_snapshots` current from GitHub App webhooks with near-zero GitHub API usage, and brief server or tunnel outages never drop a delivery.

Non-goals: `/forge` GitHub read proxying, periodic 15-minute full-repo reconcile crons, or in-app OAuth sign-in.

## Plan

Split from the [ingest server](/quest/m0/visibility/ingest.md) quest, whose `/ingest/*` endpoints [kixel-ai/quest#1177](https://github.com/kixel-ai/quest/pull/1177) adds to `packages/server` (start once that PR merges; until then `ingest.md` also lists this work, and that PR's rewrite drops it). Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ payload-only GitHub webhooks for PR lifecycle (0 GitHub API calls) + `push`-triggered `quest/` tree fetch on `main` pushes only; webhook redelivery runs at startup and hourly; `/webhooks/github` runs under a Cloudflare Access Bypass policy and enforces its own HMAC.

Build on `packages/server`: route `/webhooks/github` beside `/ingest/*` in `src/main.ts`, reuse the `bounded` helper that PR adds in `src/http.ts` (GitHub caps a payload at 25 MB, so raise `Bun.serve`'s `maxRequestBodySize`, which that PR sets to the largest `INGEST` limit, to match) and `src/clickhouse.ts`'s `insert`, and map rows by each table's column comments (a `## Caused by` breakage's `fix_repository` is the fix's own repository, which may differ from the culprit's `repository`; `0`/`''` stand for an absent culprit, fix, or incident).

- Verify `X-Hub-Signature-256` against the App's webhook secret in constant time before parsing; refuse unknown events with 204.
- `pull_request` and `pull_request_review`: upsert directly from the payload into `pull_events` (keyed by `X-GitHub-Delivery`) and `pulls` (versioned by the payload's `updated_at`, so a redelivered older event never wins), reading `quest`, `size`, and `waits` from the head branch and body; on merge, parse `## Caused by` lines (reusing `packages/web/src/caused.ts`'s `causedBy`/`breakagesOf`, which already read severity and replaced fixes, moved to `packages/core`) into `breakages`. 0 GitHub API calls.
- `push` to the default branch: when a commit touched `quest/`, the payload's commit list is truncated (GitHub lists at most 20), or on initial seed, fetch the `quest/` directory at the pushed SHA in one operation (a shallow sparse git fetch costing 0 REST quota, or a single tarball or GraphQL tree-blob query, never per-file blob REST calls) and insert a `quest_trees` row plus its `quest_snapshots` batch, deriving each quest's state with `packages/core`'s readers.
- Downtime recovery: on startup and hourly, list recent App webhook deliveries (`GET /app/hook/deliveries`, one call an hour when healthy) and redeliver each delivery `guid` with no successful attempt in the window (`POST /app/hook/deliveries/{delivery_id}/attempts`), since every attempt is its own list entry and a delivery that succeeded on retry still has a failed one.
- A one-shot admin command (`quest sync-tree <owner/repo>` or an authenticated admin endpoint) seeds a repository's initial `quest/` tree and open PRs once, with no recurring cron.
- Webhook URL cutover: the one Kixel Quest GitHub App delivers to the legacy Worker's `/github/webhook` (`packages/web/src/github.ts`'s manifest), whose App ID, private key, and webhook secret sit in D1's `app` table, and the Worker's installation, PR, and CI-run indexes (`packages/web/src/webhook.ts`) still read those deliveries until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md). See `## Waiting` for how deliveries reach both; redelivery runs against whichever App the server holds.
- New server environment: the App's webhook secret, App ID, and private key (for redelivery and tree fetches), each from the secrets manager; plan their deployment in the host-configuration repository.

Tests: HMAC verification refuses a bad or missing signature in constant time; PR and review webhooks upsert `pulls`/`pull_events` with 0 outbound GitHub calls, and a redelivered older event never replaces a newer row; a merged fix's `## Caused by` lines land in `breakages`; a `main` push touching `quest/` fetches the tree in exactly one operation and one not touching it fetches nothing; startup and hourly redelivery retries only deliveries with no successful attempt; a truncated `main` push fetches the tree.

## Waiting

- Maintainer: How do GitHub App webhook deliveries reach both the new `packages/server` `/webhooks/github` and the legacy Worker's `/github/webhook`, which still feeds the Worker's installation, PR, and CI-run indexes until retire-cf-worker.md removes it? A GitHub App has exactly one webhook URL.
  - Repoint and forward (Recommended) - move the existing App's credentials from D1 to the secrets manager, point its webhook URL at the server, and have the server forward each verified delivery's raw body and headers to the Worker until retirement; one App, no reinstalls, and redelivery covers both
  - Second App - register a new App for the server and install it everywhere; no forwarding code, but every installation is redone and two Apps hold the same permissions until retirement
  - Repoint only - move the URL and let the Worker's PR index go stale until retirement; no extra code, but the live Worker loses installation, PR, and CI events
