# [M] Serve typed POST /ingest/pr-state on packages/server under QUEST_INGEST_TOKEN

## Goal

Add a single typed `POST /ingest/pr-state` endpoint on `packages/server` (under the existing Cloudflare Access Bypass prefix `/ingest/*`, with shared request/response codecs in `@kixel-ai/quest-protocol`), authenticated by `QUEST_INGEST_TOKEN`, that returns batched hold ownership, writer spend/arm, review progress, and flagged decisions from ClickHouse so operational CLI commands no longer ship raw ClickHouse SQL or require `QUEST_QUERY_TOKEN`.

Non-goals: switching `packages/cli` callers off ClickHouse SQL (done in [cli-pr-state-client.md](/quest/m1/cli-redesign/cli-pr-state-client.md) once the server endpoint ships) or retiring `POST /api/query` for ad-hoc `quest query` analytics.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ add `POST /ingest/pr-state` under the existing `/ingest/*` Access Bypass prefix, authenticated with `QUEST_INGEST_TOKEN` (the same host operational token used by `/ingest/*` and `GET /ingest/review-decisions`), reserving `QUEST_QUERY_TOKEN` strictly for ad-hoc `quest query` SQL (rejected: placing the route outside `/ingest/*`, which would require a Cloudflare Access Bypass change; accepting both tokens; keeping operational reads on `QUEST_QUERY_TOKEN`).

Implementation:

- **Wire contract (`packages/protocol/src/pr-state.ts`, re-exported from `@kixel-ai/quest-core`)**:
  - Define strict request (`{ holds?: HeldPullRef[]; pulls?: PullRef[]; decisions?: DecisionLookupRef[] }`, bounded batch limits) and response (`{ holds, writers, progress, decisions }`) types and parsers.
- **Server handler (`packages/server/src/ingest.ts`, new `packages/server/src/pr-state.ts`)**:
  - Mount `POST /ingest/pr-state` alongside `GET /ingest/review-decisions` and `GET /ingest/repositories` under `/ingest/*` (already covered by Cloudflare Access Bypass per [visibility/README.md](/quest/m0/visibility/README.md)), authenticated with `QUEST_INGEST_TOKEN` (`ingestTokens`), using the verified `poster.login` to evaluate hold ownership without trusting client-supplied viewer names.
  - Execute the parameterized ClickHouse queries for `v_hold_owners`, `v_writer_spend`, verified review runs/findings/outcomes/supersessions (replacing `packages/cli/src/review/progress.ts:249-287`'s embedded CTE), and review decisions server-side inside `packages/server`, keeping ClickHouse table/view details encapsulated behind the wire contract.
  - Enforce repository coverage / visibility checks matching existing `/ingest/review-decisions` rules so private/uncovered repositories stay isolated.
- **Keep legacy endpoints working during rollout**: leave `GET /ingest/review-decisions` and `/api/query` intact until [cli-pr-state-client.md](/quest/m1/cli-redesign/cli-pr-state-client.md) switches the CLI over.
- **Tests**: add server and ClickHouse integration tests in `packages/server/test/` covering auth (`QUEST_INGEST_TOKEN` accepted, `QUEST_QUERY_TOKEN` rejected), batch limits, `poster.login` hold-end filtering, writer arm/model aggregation, verified review progress, and decision recovery.

## Related

- [Switch CLI operational reads to POST /ingest/pr-state and delete embedded SQL](/quest/m1/cli-redesign/cli-pr-state-client.md) - CLI consumer that switches once this ships
- [Build zero-dep schema combinators in protocol and replace hand-rolled validators](/quest/m1/cli-redesign/protocol-schema-combinators.md) - schema codecs in `@kixel-ai/quest-protocol`
