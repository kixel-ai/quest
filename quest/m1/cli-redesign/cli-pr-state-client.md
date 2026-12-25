# [S] Switch CLI operational reads to POST /ingest/pr-state and delete embedded SQL

## Goal

Switch `packages/cli`'s operational server reads (`holdEnds`, `knownWriters`, `postedProgress`, and `recoverDecisions`) onto `POST /ingest/pr-state` using `QUEST_INGEST_TOKEN`, deleting all raw ClickHouse SQL and JSON-in-JSONL parsing from `packages/cli` and eliminating silent cross-host review-lock blindness when `query.json` is absent.

Non-goals: changing `quest query` (which keeps `QUEST_QUERY_TOKEN` and `POST /api/query` for ad-hoc SQL) or changing ClickHouse tables on `packages/server`.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ switch all CLI operational reads (`holdEnds`, `knownWriters`, `postedProgress`, `recoverDecisions`) onto `POST /ingest/pr-state` authenticated with `QUEST_INGEST_TOKEN`, removing embedded ClickHouse SQL and `query.json` lookups from operational commands (rejected: keeping raw ClickHouse SQL in `packages/cli` or requiring both `ingest.json` and `query.json` on agent hosts).

Implementation:

- **Verify live server rollout first**: confirm the deployed server serves `POST /ingest/pr-state` (from [server-pr-state-endpoint.md](/quest/m1/cli-redesign/server-pr-state-endpoint.md)) before deleting the legacy CLI SQL paths.
- **Typed client (`packages/cli/src/telemetry/pr-state.ts`)**:
  - Call `POST /ingest/pr-state` via `ingestTarget` (`QUEST_INGEST_TOKEN` / `ingest.json`) with the shared `@kixel-ai/quest-protocol` request/response parser.
  - Batch hold, writer, progress, and decision lookups in one round trip where callers need more than one (e.g., `quest review` preflight).
- **Delete embedded SQL & parsers across `packages/cli`**:
  - `packages/cli/src/pr/hold-owners.ts:288-340`: replace `v_hold_owners` SQL string + `KEY` regex + `query()` call with `prState({ holds })`.
  - `packages/cli/src/pr/writers.ts:43-155`: replace `writerSql`, `repositoryFilter`, `parseWriterRows`, and `reviewQuery()` with `prState({ pulls })`.
  - `packages/cli/src/review/progress.ts:249-362`: replace the 39-line `progressSql` CTE and JSON-in-JSONL `postedProgress` parser with `prState({ pulls })`.
  - `packages/cli/src/review/record.ts:753-810`: migrate `recoverDecisions()` off `GET /ingest/review-decisions` onto `prState({ decisions })`, and drop the retired `GET /ingest/review-decisions` route from `packages/server` once no active CLI needs it.
- **Tests & docs**: update `packages/cli/test/`, `tests/e2e/`, `packages/server/test/skew.test.ts`, and `docs/telemetry.md` so operational reads require only `ingest.json` / `QUEST_INGEST_TOKEN` and fail/warn consistently without silent cross-host lock blindness.

## Required

- [Serve typed POST /ingest/pr-state on packages/server under QUEST_INGEST_TOKEN](/quest/m1/cli-redesign/server-pr-state-endpoint.md) - server endpoint must exist before CLI switches to it

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - consumer of `postedProgress` and `recoverDecisions`
