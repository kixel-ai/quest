# [S] Harden kixel.quest graceful shutdown, broker single-flight, ClickHouse write timeouts, and health

## Goal

Stop server deploys from interrupting multi-table ClickHouse writes or stranding `/tmp/quest-tree-*` clones, prevent stuck ClickHouse inserts and unrecoverable webhook GUIDs from degrading `/api/health` permanently, eliminate thundering-herd token mints in the read-token broker, and log `writerAccess` upstream failures clearly.

Non-goals: changing ClickHouse table schemas, adding external state stores, or modifying deployment scripts outside this repository.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit; brokered read tokens introduced in [#2472](https://github.com/kixel-ai/quest/pull/2472)): ✅ fix `kixel.quest` server graceful shutdown, ClickHouse write timeouts, broker single-flight + 401 refresh, redelivery GUID expiry, and `writerAccess` error logging in `m0` (rejected: deferring sticky `/api/health` 503 and partial-write shutdown hazards).

Implementation:

- **Graceful `SIGTERM`/`SIGINT` drain (`packages/server/src/main.ts`, `packages/server/src/shared/background.ts`, `packages/server/src/shared/sync-tree.ts`)**:
  - Handle `SIGTERM` and `SIGINT` by calling `server.stop()` (draining in-flight HTTP requests within a bounded grace window) and stopping `redelivery`/`repositories`/`culprits` background loops cleanly.
  - Place `sync-tree` temporary clones inside a per-process parent directory (instead of flat shared `/tmp/quest-tree-*`) and remove only this process's own parent on shutdown so a server restart never deletes a concurrent `kixel-quest-sync-tree` clone.
- **ClickHouse write timeouts & `writerAccess` logging (`packages/server/src/ingest.ts`, `packages/server/src/shared/clickhouse.ts`, `packages/server/src/shared/webhook.ts`)**:
  - Attach a bounded `AbortSignal.timeout` (within Bun's `idleTimeout` budget) to ClickHouse write `insert()` calls in ingest and webhook handlers so a wedged DB connection fails cleanly with 502 instead of hanging past `idleTimeout`.
  - Log the caught error with structured context (`repository_id`, `installation`, `sender`, `error`) in `writerAccess()` (`packages/server/src/ingest.ts:314`) instead of swallowing it in a bare `catch {}`.
- **Single-flight broker & 401 token refresh (`packages/server/src/shared/github.ts`, `packages/server/src/ingest.ts`)**:
  - Deduplicate concurrent in-flight `readToken(installation, repository)` and `token(installation)` mints with an in-flight `Map<string, Promise<...>>` (cleared in `finally`) so parallel CLI hosts do not mint redundant installation tokens on expiry; let `GET /ingest/github-read-token` accept an optional rejected-token digest so a CLI reporting a 401 forces a fresh mint instead of receiving the same cached token.
  - Retry once with `fresh: true` on unexpected HTTP 401 from GitHub using a cached installation token, and add bounded retry on transient 5xx/429 in server GitHub reads.
- **Expire unrecoverable webhook GUIDs (`packages/server/src/redelivery.ts`, `packages/server/src/health.ts`)**:
  - Track first-seen timestamps on `unresolved` GUIDs, move GUIDs past GitHub's webhook delivery retention window into a bounded remembered `expired` set (exposing `expiredCount`), and make subsequent sweeps skip both retrying and re-adding remembered expired GUIDs so a recent failed retry attempt never flips `/api/health` back to 503.
- **Tests**: unit tests in `packages/server/test/` covering `readToken` single-flight concurrency + rejected-digest fresh mint + 401 refresh, `writerAccess` error logging, ClickHouse insert timeout returning 502, `redelivery` GUID expiry remaining clear across a subsequent sweep with a fresh failed attempt, and clean `SIGTERM` shutdown draining background loops without touching sibling temp clones.

## Related

- [Evict stale GitHub read tokens on 401, fail fast on secondary rate limits, and clarify forge errors](/quest/m0/reliability/github-token-401-and-rate-limit-failfast.md) - client-side cached-token 401 recovery
