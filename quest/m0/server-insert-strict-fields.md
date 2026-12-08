# [S] Reject unknown row fields on ClickHouse inserts

## Goal

Pass `input_format_skip_unknown_fields: "0"` in `packages/server/src/shared/clickhouse.ts`'s `insert` helper so mapper/table mismatches fail loud instead of silently storing partial rows, update pre-`0017` fixtures in `packages/server/test/schema.test.ts` that rely on silent dropping, and verify sync ingest, buffered async inserts, `quest sync-tree`, and R2 backfill against live ClickHouse.

Non-goals: changing ClickHouse reader profiles globally, disabling omitted optional/default columns, or breaking expand-before-contract migration compatibility for senders.

## Plan

`packages/server/src/shared/clickhouse.ts`'s `insert` posts `JSONEachRow` without `input_format_skip_unknown_fields = 0`, so ClickHouse defaults to `1` and silently drops fields a table lacks while answering HTTP 200.

- Add `input_format_skip_unknown_fields: "0"` to `insert` in `packages/server/src/shared/clickhouse.ts`.
- Audit all production `insert` callers against their target schemas:
  - Network-facing GitHub webhooks and quest/repo sync (`packages/server/src/shared/webhook.ts`, `packages/server/src/shared/tree.ts`, `packages/server/src/shared/repositories.ts`, `packages/server/src/refs.ts`, `packages/server/src/culprits.ts`, `packages/server/src/breakage-override.ts`, `packages/server/src/ingest.ts`).
  - Buffered async inserts in `packages/server/src/task-cache.ts` (`buffered = true`, `async_insert = 1`, `wait_for_async_insert = 1`).
  - `packages/server/src/backfill.ts` (`stamped()` attaches `ingested_at` to every mapped table written through `clickhouseSink`; confirm every target table defines `ingested_at`).
  - `packages/server/src/shared/sync-tree.ts` (bundled into the CLI).
  - Canonical payloads in `packages/server/test/e2e.test.ts`.
- Update pre-`0017` migration tests in `packages/server/test/schema.test.ts` (which currently feed `pull()` / `session()` rows carrying `repository_id` from `packages/server/test/seed.ts` into pre-`0017` schemas) so they emit only columns that existed at that migration step.
- Add negative tests proving unknown fields fail loud without acknowledging partial rows across sync HTTP ingest, GitHub webhook writes, buffered async inserts, and the backfill path, while omitted optional/default columns still succeed.
- Verification: `just check` and `just test` pass on Linux/macOS with live ClickHouse (`packages/server` suite including `e2e.test.ts`, `schema.test.ts`, `ingest.test.ts`, `backfill.test.ts`).

## Hosts

- linux - requires live ClickHouse for server tests
- macos - requires live ClickHouse for server tests

## Closes

- [#1660](https://github.com/kixel-ai/quest/issues/1660)
