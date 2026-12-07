# [XS] Deploy the GitHub App webhooks and cut the App over to packages/server

## Goal

In production, `POST /webhooks/github` in `packages/server` (HMAC-SHA256 verified) keeps ClickHouse's `pulls`, `pull_events`, `breakage_reports`, `claim_branches`, `quest_trees`, and `quest_snapshots` current from GitHub App webhooks with near-zero GitHub API usage, startup and hourly redelivery recovers deliveries dropped during an outage, and the existing App delivers straight to it with no legacy Worker forwarding.

Non-goals: `/forge` GitHub read proxying, periodic 15-minute full-repo reconcile crons, or in-app OAuth sign-in.

## Plan

Split 2026-12-06 ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)): this quest keeps only the deployment, seeding, and cutover, which can run now that the webhook forwarding removal landed in [kixel-ai/quest#1508](https://github.com/kixel-ai/quest/pull/1508), so the code carried no `## Waiting` item. The webhook handler, `## Caused by` parsing, `main`-push `quest/` tree snapshots, `claim_branches` tracking, `v_quests` claim overlay, redelivery, and `quest sync-tree` landed in [kixel-ai/quest#1259](https://github.com/kixel-ai/quest/pull/1259).

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ payload-only GitHub webhooks for PR lifecycle (0 GitHub API calls) + `push`-triggered `quest/` tree fetch on `main` pushes only; webhook redelivery runs at startup and hourly; `/webhooks/github` runs under a Cloudflare Access Bypass policy and enforces its own HMAC. Settled 2026-12-02 ([kixel-ai/quest#1259](https://github.com/kixel-ai/quest/pull/1259#issuecomment-7350358416)): tree fetch ✅ shallow sparse Git fetch at the pushed SHA (rejected: archive download; GraphQL tree/blob query); seeding ✅ host-local `quest sync-tree <owner/repo>` (rejected: authenticated admin endpoint); claim release on queue landing ✅ trust `landed` events only from the designated queue sender, matched on repository, base, PR number and tested head (rejected: separate signed landing records).

- Webhook URL cutover (amended 2026-12-05, maintainer, `/quest-import` closing [kixel-ai/quest#1429](https://github.com/kixel-ai/quest/issues/1429), superseding 2026-12-01's `repoint and forward`): ✅ direct cutover with no legacy Worker forwarding (rejected: forwarding to `packages/web` with a new `GITHUB_WEBHOOK_SECRET` fallback; a second App). Now that `packages/server` is built and packaged and the legacy Worker's `/factory` is already broken ([kixel-ai/quest#1401](https://github.com/kixel-ai/quest/issues/1401)), deploy `packages/server` without forwarding, verify dashboards via backfill and `quest sync-tree`, then rotate the App webhook secret and repoint the App URL directly at `/webhooks/github` back-to-back with [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md). Accepted degradation during the brief gap before retirement: repositories newly installed after repointing won't appear in the legacy Worker's `/forge` listing (existing installations remain in D1), and legacy Worker claims/PR status stop receiving webhook pushes.
- Cutover decoupling (decided 2026-12-06, maintainer, `/quest-plan` prioritizing the `kixel.quest` cutover): ✅ cut over DNS and webhooks once [review-post-repo-id.md](/quest/m0/visibility/review-post-repo-id.md), [test-ingest-isolation.md](/quest/m0/visibility/test-ingest-isolation.md), [retarget-legacy-records.md](/quest/m0/visibility/retarget-legacy-records.md), [r2-backfill.md](/quest/m0/visibility/r2-backfill.md), and the self-hosted server's webhook/tunnel setup are ready, without waiting on macOS/Windows file-based config ([ingest-config-file.md](/quest/m0/visibility/ingest-config-file.md), required before retirement instead) (rejected: waiting on macOS/Windows config before DNS cutover; switching DNS before R2 parity; dropping R2 backfill).
- Legacy API routes during cutover: while DNS routes `kixel.quest` to the self-hosted server's tunnel ahead of [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md), keep `/forge` (still called for repository eligibility even when posting to `/ingest`) and `/records` plus legacy OAuth/telemetry routes explicitly routed to the legacy Worker (with matching Cloudflare Access bypasses) until [ingest-config-file.md](/quest/m0/visibility/ingest-config-file.md) migrates macOS/Windows senders and [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) replaces `/forge` with `GET /ingest/repositories`.
- Server environment: the App's webhook secret, App ID, and private key (for redelivery and tree fetches), each from the secrets manager; plan their deployment in the host-configuration repository.
- Verified 2026-12-05 (`/quest-run`): `gh api /apps/kixel-quest --jq .events` lists `delete` and `repository`, so the App already delivers branch deletions, renames, and transfers.

Once both waits clear, a PR deletes this quest after confirming in ClickHouse (`quest query`) that a PR opened after cutover appears in `pulls` and a `main` push touching `quest/` wrote a `quest_trees` row.

## Waiting

- Host configuration: bump `quest` past [kixel-ai/quest#1508](https://github.com/kixel-ai/quest/pull/1508), provision the App credentials (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and a fresh rotated `GITHUB_WEBHOOK_SECRET`) and the queue identity (`QUEST_QUEUE_SENDER`) from the secrets manager, and set `QUEST_INTERNAL_OWNERS` to the owners whose repositories count toward breakages (`kixelated,kixel-ai,moq-dev`); the server refuses to start with the App configured and this unset. Redeploy the self-hosted server without `GITHUB_WEBHOOK_FORWARD_URL` and with Access Bypass on `/webhooks/github`; during DNS cutover, keep `/forge`, `/records`, and legacy OAuth/telemetry routes routed to the legacy Worker (bypassing Access) until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) retires them. Verify a signed delivery reaches ClickHouse.
- Maintainer (action): on the server host, run `quest sync-tree <owner/repo>` for each installation repository; at cutover, rotate the existing App's webhook secret to match `GITHUB_WEBHOOK_SECRET`, switch its webhook URL to `/webhooks/github`, and verify delivery history and branch deletion after cutover.

## Required

- [R2 backfill into ClickHouse](/quest/m0/visibility/r2-backfill.md) - R2 parity and initial production import complete before DNS and webhook cutover
- [Fix review-post repository ID rejection on packages/server](/quest/m0/visibility/review-post-repo-id.md) - review posts from agent hosts must succeed on `packages/server` before cutover
- [Isolate tests from host ingest and query environment variables](/quest/m0/visibility/test-ingest-isolation.md) - local test runs must not pollute ClickHouse on hosts configured for `kixel.quest`
- [Retarget pending legacy-Worker session records to QUEST_INGEST_URL](/quest/m0/visibility/retarget-legacy-records.md) - agent hosts must move off the broken legacy Worker without blocking on `/records` 500s

## Closes

- [#1216](https://github.com/kixel-ai/quest/issues/1216)
