# [M] Shared declarative experiment registry and multi-experiment ingest

## Goal

Replace the split writer-only `COHORTS` (`packages/cli/src/models.ts`) and `EXPERIMENTS` (`packages/server/dashboards/routing.ts`) definitions and ad-hoc review/breaker hashes with one declarative experiment registry in `@kixel-ai/quest-core`, and add expand-side `routing.experiments` ingestion and ClickHouse storage so a single session can carry multiple concurrent 2-arm or N-arm experiment assignments without breaking older CLIs.

Non-goals: emitting `routing.experiments` from `packages/cli` (waits for deploy in [rollout.md](/quest/m1/experiments/rollout.md)), launching the new Claude review pilots, or changing `#models/experiments` UI panels (owned by [dashboard-ui.md](/quest/m1/experiments/dashboard-ui.md)).

## Plan

Decided 2026-12-15 (maintainer, `/quest-plan`): ✅ unify 2-arm and N-arm experiments across writers, reviewers, and breaker into one shared registry in `@kixel-ai/quest-core` with multi-experiment recording (rejected: writer-only registry; 2-arm only without `reviewShift`; leaving `breakerPilot` outside the registry).

Implementation guidance:

- Create `packages/core/src/core/experiments.ts` exporting:
  - Declarative `Experiment` definitions with `id`, `surface` (`"writer" | "reviewer" | "breaker"`), `sizes`, `control`, an **ordered** `arms: readonly { arm: string; share: number; label: string }[]` (shares in 256ths summing to 256; order defines the `[0, 256)` cumulative byte buckets), `start` (UTC `YYYY-MM-DD`), and explicit `hashPrefix: string` (empty string `""` hashes bare `key`; non-empty hashes `"${hashPrefix}:${key}"`).
  - Deterministic `drawExperiment(experiment, key)` taking `sha256(hashInput)[0]` and selecting the first arm whose cumulative `share` exceeds the byte (with no 50/50 parity special case needed for active cohorts; if an unprefixed legacy 50/50 cohort ever needs parity, represent it explicitly rather than silently).
  - Active registry entries migrating every running experiment byte-identically:
    - Existing writer `COHORTS`: `hashPrefix: ""` (bare quest path), ordered `[{ arm: "B", share: 64, ... }, { arm: "A", share: 192, ... }]`, `control: "A"` (matching `drawArm` in `packages/cli/src/models.ts:185-188`).
    - `review-shift`: `hashPrefix: "review"`, ordered `[{ arm: "down", share: 64, ... }, { arm: "up", share: 64, ... }, { arm: "nominal", share: 128, ... }]`, `control: "nominal"` (matching `reviewShift` in `packages/cli/src/models.ts:103-106`).
    - `breaker`: `hashPrefix: "breaker"`, sizes `["L", "XL"]`, ordered `[{ arm: "breaker", share: 64, ... }, { arm: "control", share: 192, ... }]`, `control: "control"` (matching `breakerPilot` in `packages/cli/src/models.ts:109-110`).
  - Writer arm-to-`Model` mappings stay in `packages/cli/src/models.ts`, keyed exhaustively by active writer experiment ID and arm name, enforced by a unit test verifying every active writer experiment arm maps to a valid `Model` entry and vice versa.
- Delete the duplicated `EXPERIMENTS` constant in `packages/server/dashboards/routing.ts` (and its mirror test in `packages/server/test/routing.test.ts`), reading active writer experiments directly from `@kixel-ai/quest-core/core`.
- Expand-side wire contract (mixed-version safe):
  - Add optional `experiments?: Record<string, string>` to `Routing` in `packages/core/src/core/record.ts` and validate it in `parseRouting` (non-empty string keys and values; reject prototype keys) and `packages/web/src/schema.ts`.
  - Add `"experiments"` to `Unsent["records"]` in `packages/server/test/wire.ts` so `server-skew` passes before CLI emission.
  - Add the next numbered ClickHouse migration adding `experiments Map(LowCardinality(String), LowCardinality(String))` to `sessions`, populated in `packages/server/src/rows.ts` from `routing.experiments` merged with legacy `{ [cohort]: arm }` when present (and backfilled in views via `if(notEmpty(experiments), experiments, if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map()))`).
  - Expose per-PR/seat `experiments` maps in `v_sessions`, `v_priced_sessions`, `ui_writer_pulls`, and `ui_reviewer_pulls` (keeping existing `arm` and `cohort` columns intact for current queries).

Tests: unit tests for deterministic 2-arm and N-arm ordered bucket shares (explicitly asserting byte-identical draws against legacy `questWriters`, `reviewShift`, and `breakerPilot` across representative keys), writer arm-to-`Model` exhaustiveness, strict `parseRouting` validation, `server-skew`, and ClickHouse migration/ingest tests covering legacy `(cohort, arm)`, multi-experiment `routing.experiments`, and mixed payloads.

## Related

- [Verify server accepts multi-experiment session telemetry before CLI emits it](/quest/m1/experiments/rollout.md) - gates CLI emission
- [Render writer, reviewer, and breaker experiments in #models/experiments](/quest/m1/experiments/dashboard-ui.md) - consumes the shared registry and views
