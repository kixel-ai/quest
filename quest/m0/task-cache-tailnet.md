# [S] Support fast tailnet HTTP backend for quest test remote task cache

## Goal

Allow `quest test`'s remote task cache to target a fast tailnet HTTP cache server (configured by host environment/config) ahead of or instead of `https://kixel.quest/tasks/*`, with optional fallback to the Backblaze B2 Cloudflare Worker, so workstations and self-hosted CI runners across the tailnet share `quest test` passes at LAN speed without B2/Cloudflare round-trips.

Non-goals: deploying or operating the tailnet HTTP cache server itself (which lives in host configuration per `AGENTS.md`), changing the `@kixel-ai/quest-core` task digest formula, or weakening public/private repository cache isolation.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, Q2):

- ✅ **Fast tailnet HTTP task-cache backend with optional B2 fallback:** after unblocking and landing [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092) without waiting on `v_cache_repeats`, configure `quest test` to read and write passes through our fast tailnet HTTP cache server, with optional fallback to the `https://kixel.quest/tasks/*` B2 Worker (e.g. to pick up passes published by GitHub-hosted nightlies).

Implementation design (`packages/cli/src/task-cache-remote.ts`, `packages/cli/src/test.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **Configurable primary + optional fallback endpoints:**
   - Allow configuring the remote task-cache base URL via environment/config (e.g. `QUEST_TASK_CACHE_URL`, defaulting to `https://kixel.quest` when unset) and an optional secondary read-fallback URL (`QUEST_TASK_CACHE_FALLBACK_URL`, e.g. `https://kixel.quest` when `QUEST_TASK_CACHE_URL` points at the tailnet server).
   - Keep the exact `/tasks/lookup` and `/tasks/upload` JSON wire protocol from `@kixel-ai/quest-core/core/task-cache` (`TaskLookup`, `TaskUpload`, `parseTaskLookupAnswer`, `parseTaskPass`) so the tailnet server and the B2 Worker remain wire-compatible.
2. **Trusted tailnet reads and writes with strict credential scoping:**
   - Support a host-configured bearer token for the tailnet endpoint (separate from public/B2 org tokens) so both trusted workstations and self-hosted tailnet CI runners can look up AND upload verified task passes to the tailnet server, while unreviewed runs stay read-only (`--no-local-cache`, no write token).
   - Never leak the tailnet or org bearer token to a cross-origin redirect or presigned B2 URL: attach `Authorization` only when fetching a pass URL whose origin matches the configured cache endpoint, and omit it for presigned external URLs.
   - Preserve strict `visibility` (`public` vs `private`) separation on every lookup and upload.
3. **Optional fallback lookup and fail-loud error policy:**
   - On a batch lookup miss from the primary tailnet server, if `QUEST_TASK_CACHE_FALLBACK_URL` is configured, query the fallback endpoint for the remaining missed digests only; cache any fallback hit locally (unless `--no-local-cache`) and optionally backfill or leave it to the primary server.
   - Keep fail-loud behavior on HTTP 401/403/5xx or network errors from configured endpoints (with `--no-remote-cache` remaining the explicit offline/outage escape hatch).
4. **Verification:**
   - Add tests in `test/test.test.ts` (and `test/task-cache.test.ts`) against mocked HTTP servers covering: custom `QUEST_TASK_CACHE_URL` lookup and upload; primary miss falling through to `QUEST_TASK_CACHE_FALLBACK_URL`; same-origin bearer auth sent to tailnet pass downloads and stripped on cross-origin presigned URLs; strict public/private visibility routing; and fail-loud error handling on primary/fallback auth or 5xx failures.
   - Document `QUEST_TASK_CACHE_URL` and `QUEST_TASK_CACHE_FALLBACK_URL` concisely in `README.md`.

## Required

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - ships the base remote task-cache client and wire protocol in `quest test`

## Related

- [Allow shared same-host quest test task cache across local agents and CI runners](/quest/m0/task-cache-same-host.md) - shares passes directly on disk between local agents and `ci-slot` runners
