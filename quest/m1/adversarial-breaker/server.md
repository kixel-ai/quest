# [S] Accept breaking role and breaker outcome fields in telemetry ingest

## Goal

`packages/core` and `packages/server` accept the `"breaking"` session role and optional breaker outcome fields (`breakerVerdict`: `"reproduced" | "clean" | "outage"`, `breakerSummary`: nullable string) on session records under `Unsent`, storing them in ClickHouse so `quest break` can safely emit them after deployment without breaking `server-skew` or existing senders.

Non-goals: sending `"breaking"` records from the CLI yet; adding an `arm` wire field (recomputed deterministically at readout time).

## Plan

The shared design and deploy ordering are in the [epic README](/quest/m1/adversarial-breaker/README.md).

- **Core schema (`packages/core/src/core/record.ts`):**
  - Add `"breaking"` to `ROLES`.
  - Add optional `breakerVerdict?: "reproduced" | "clean" | "outage" | null` and `breakerSummary?: string | null` on session records (validated strictly: `breakerVerdict` present only when `role === "breaking"`, `breakerSummary` non-empty only when `breakerVerdict === "reproduced"`). Do not reuse or modify the writer `arm` field (`A`/`B`).
- **Wire fixture (`packages/server/test/wire.ts`):**
  - Register `"breaking"` and the two optional fields under `Unsent` so `server-skew` passes against the merge base while ensuring no sender emits them before rollout.
- **ClickHouse migration & ingest (`packages/server/`):**
  - Additive `ALTER TABLE` adding nullable `breaker_verdict` and `breaker_summary` columns (preserving compatibility with existing rows and rollback) and mapping them in ingest.
- **Tests:** parser accepts records with and without the new role/fields and rejects invalid combinations (e.g., `breakerVerdict` on non-`breaking` sessions); ClickHouse ingest stores `NULL` for existing records and values for `"breaking"` records; `server-skew` passes against the merge base.
