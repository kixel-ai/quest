# [S] Retarget pending legacy-Worker session records to QUEST_INGEST_URL

## Goal

When a host configures `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN`, `quest records sender` delivers any pending session records originally queued for the legacy Cloudflare Worker (`https://kixel.quest`, non-`/ingest`) directly to `QUEST_INGEST_URL/ingest` instead of stranding them or blocking cutover on legacy Worker `/records` 500s.

Non-goals: debugging additional legacy Durable Object OOMs in `packages/web`, silently cross-posting between two distinct `/ingest` origins, or falling back from an `/ingest` destination to the legacy Worker.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan` prioritizing the `kixel.quest` cutover): ✅ retarget pending legacy-Worker session records directly to `QUEST_INGEST_URL` when configured and stop fighting legacy Worker `/records` DO OOMs (rejected: waiting to verify legacy Worker draining after `#1477`; abandoning queued local session records on hosts).

- In `packages/cli/src/send.ts` (`prepare`) and `packages/cli/src/tokens.ts` (`telemetryToken`), when `ingestTarget(env)` is configured (`target.url + "/ingest"`), accept queued stops whose recorded `url` is exactly the default production Worker origin `https://kixel.quest` and send them to `target.url + "/ingest"` with `target.token`, resolving `repositoryId` through the same GitHub lookup `prepare` already runs and settling each queued file once accepted.
- Keep non-default legacy Worker origins (e.g. a local or staging `QUEST_KIXEL_URL`), mismatched `/ingest` origins (for example, staging vs production `/ingest` URLs), and reverse `/ingest -> legacy Worker` pairs blocked with the existing mismatch notice so local/staging queues never leak into production ClickHouse and staging/production cutover drains stay isolated.
- Through cutover, retargeted groups keep the existing `/forge` repository eligibility check against `https://kixel.quest` (which [webhooks.md](/quest/m0/visibility/webhooks.md) keeps routed to the legacy Worker until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) replaces it with `GET /ingest/repositories`).
- Keep host-configuration rollout separate: once this lands, the host-configuration repository stops blocking Linux sender cutover on draining legacy Worker queues.
- Add unit tests covering `https://kixel.quest` pending stops retargeted to `QUEST_INGEST_URL/ingest` (including resolving `repositoryId` and settling pending files), while verifying non-default `QUEST_KIXEL_URL` origins, two distinct `/ingest` origins, and `/ingest -> legacy` still wait without cross-posting.

## Closes

- [#1470](https://github.com/kixel-ai/quest/issues/1470)
