# [S] Accept and store Claude resume lineage in ClickHouse and v_sessions

## Goal

Add optional `resumeLineage` support to the `/ingest/records` schema, ClickHouse `sessions` table, and `v_sessions` view — partitioning top-level Claude sessions by `(host, repository_id, repository, start, resume_lineage)` while keeping the existing `unrelated` monotonic-token guard and legacy fallback — so the server can deploy safely ahead of CLI senders under `tests.server-skew` and never drop spend from either same-millisecond parallel Claude sessions or forked Claude sessions.

Non-goals: extracting or sending `resumeLineage` from the CLI (owned by [claude-resume-lineage-sender.md](/quest/m1/claude-resume-lineage-sender.md) after this deploys so `tests.server-skew` passes), modifying `kixel-ai/token-max`, overloading `parent`, or backfilling guessed lineage onto historical rows.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ carry an explicit Claude resume-lineage ID on `SessionRecord`/`sessions` and retain the existing heuristic only for legacy rows without it (rejected: disabling heuristic collapsing for legacy rows too; closing and accepting collisions until `#2358`). Split into server-first (`Unsent`) and deploy-gated sender quests so `tests.server-skew` passes cleanly.

Implementation:

- **Optional wire field & ClickHouse schema (`packages/core/src/record.ts`, `packages/server/src/endpoints/records.ts`, `packages/server/migrations/`, `packages/server/test/wire/`)**:
  - Add optional `resumeLineage?: string | null` to `SessionRecord` and `parseRecord` / `parseUpload` (preserving strict unknown-field rejection for other keys).
  - Register `resumeLineage` under `Unsent` in `packages/server/test/wire/` so `tests.server-skew` verifies the new server accepts both old and new payloads without requiring the merge base's older server to accept a field no CLI sends yet.
  - Add a `resume_lineage String DEFAULT ''` (or nullable) column to ClickHouse `sessions` via a new migration and map `r.resumeLineage ?? ""` in `packages/server/src/endpoints/records.ts`, leaving historical rows untouched (`''`).
- **Fork-safe `v_sessions` partition (`packages/server/migrations/views/sessions.sql`)**:
  - Keep `start` in the `starts` window AND keep the `unrelated` (equal-end / shrinking-token) guard, extending the partition to `PARTITION BY host, repository_id, repository, start, resume_lineage`:
    - Two parallel top-level Claude sessions sharing a millisecond `start` with monotonically growing tokens carry distinct `resume_lineage` values, so they fall in separate partitions and **never** collapse.
    - A resumed Claude transcript shares both `start` and `resume_lineage`, so it collapses into one row keeping latest end/tokens, merged `pulls`, `snapshots`, `roles`, and earliest `experiments` draws.
    - A forked Claude session whose transcript copies history (and therefore may share the first message UUID / `resume_lineage`) has its own later `start` from `token-max`, so keeping `start` in the partition guarantees forked sessions **never** collapse into their parent.
    - Legacy rows with `resume_lineage = ''` remain in their own `''` partition and keep the existing `(host, repository_id, repository, start)` + `unrelated` heuristic unchanged.
- **Tests (`packages/server/test/session-resume.test.ts`, `packages/server/test/skew.test.ts`, `packages/core/test/`)**:
  - Add ClickHouse tests in `packages/server/test/session-resume.test.ts` covering:
    1. Two parallel top-level Claude sessions with identical millisecond `start`, increasing `end`, strictly increasing `input`/`cache_write`/`cache_read`/`output` tokens, and distinct `resume_lineage` both survive in `v_sessions` and both count toward spend, `snapshots`, pull attribution, prompt-cache savings, and duration views.
    2. An explicit-resume pair with the same `start` and matching `resume_lineage` collapses to one row preserving merged `pulls`, `snapshots`, `roles`, and earliest experiment draw.
    3. A forked Claude session sharing the same `resume_lineage` with a later `start` (and monotonic tokens) stays separate — both rows survive in `v_sessions`.
    4. Legacy rows with empty `resume_lineage` preserve existing collapse behavior and stay queryable alongside new rows.
  - Run `just check` (including `server-skew`) and `just test`.

## Related

- [kixel-ai/quest#2658](https://github.com/kixel-ai/quest/issues/2658) - closed once the sender quest lands
- [Extract and send Claude resume lineage on /ingest/records](/quest/m1/claude-resume-lineage-sender.md) - CLI extraction and wire activation after server deploy
- [kixel-ai/quest#2694](https://github.com/kixel-ai/quest/issues/2694) - `pages-models.test.ts` efficiency flake triggered by same-millisecond `v_sessions` collapse
