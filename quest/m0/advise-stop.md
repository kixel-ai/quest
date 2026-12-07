# [S] Ingest cross-host stall detection's review-run fields on the server

## Goal

Extend the review-run wire schema and the ClickHouse ingest server so they store and read back the fields [cross-host stall detection](/quest/m0/advise-stop-sender.md) posts, before any sender posts them:

- Update `PostedDispute` in `packages/core/src/core/reviews.ts`, `packages/server/src/rows.ts`, and the ClickHouse storage to record peer refutations and tiebreaker rulings/models/reasons alongside writer responses.
- Store and read back `rulesVersion`, finding `body`, round `notes`, `level`, and per-seat scores on each posted run, adding whatever the server lacks.
- Accept a same-upload `"refuted"` outcome for the sender's own finding without prior records.
- Remove the dead `PostedEscalation` / `escalation` schema and columns left by deleting `quest/m1/rung-escalation-ab.md`.

Non-goals: the CLI sender, stall detection, the verdict parser, and `quest usage` score drift ([sender](/quest/m0/advise-stop-sender.md)); checking the deployed server ([rollout](/quest/m0/advise-stop-rollout.md)).

## Plan

Split 2026-12-06 ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)), settled by the maintainer in [the plan PR](https://github.com/kixel-ai/quest/pull/1498#issuecomment-7468995327): this quest keeps only the server ingest and schema changes, so it carries no `## Waiting` item. [The rollout](/quest/m0/advise-stop-rollout.md) `Required`s it and checks the deployed server, and [the sender](/quest/m0/advise-stop-sender.md) `Required`s the rollout, so no release ships a sender before production accepts its fields. The sender quest keeps the earlier decisions on stall rules, the verdict invariant, nit-fix rounds, and metrics.

Agent's choices, for the implementer to revisit:

- **Wire schema updates (`packages/core/src/core/reviews.ts`, `packages/server/src/rows.ts`):**
  - Extend `PostedDispute` (and matching ClickHouse ingestion/storage) to carry peer cross-check refutation and tiebreaker ruling/model/reason alongside writer refutation/reply. Leave legacy `DISPUTE_RULERS` in `packages/core/src/core/decisions.ts` untouched so historical `/decisions` replay stays intact.
  - Delete dead `PostedEscalation` / `ReviewRun.escalation` in `packages/core/src/core/reviews.ts`, `forge.ts`, `packages/server/src/rows.ts`, and their fixtures/tests now that `quest/m1/rung-escalation-ab.md` is deleted.
- **Tag every run with `rulesVersion`:** decided 2026-11-28 with the sender's metrics; the server stores it, and the sender posts it.

Tests: updated `PostedDispute` round-trips tiebreaker rulings through ingest and `POST /api/query`, and dead `escalation` fields are gone; a run carrying `level`, `rulesVersion`, finding `body`, and round `notes` is stored and read back; a same-upload `"refuted"` outcome ingests without prior records.

## Required

- [Round 2+ anonymized peer cross-check and scoped Neon/Fable tiebreaker](/quest/m0/review-disagreement-tiebreaker.md) - defines the binding tiebreaker rulings and same-upload `"refuted"` outcomes the wire shape carries
- [Post review levels, and read out each seat and reviewing model](/quest/m0/review-third-seat.md) - defines the posted `level` the server stores
