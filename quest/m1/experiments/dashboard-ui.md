# [M] Render writer, reviewer, and breaker experiments in #models/experiments

## Goal

Extend `packages/server/dashboards/` so `kixel.quest`'s `#models/experiments` tab automatically renders live results for every active experiment in the shared `@kixel-ai/quest-core` registry—covering 2-arm and N-arm experiments across writers, reviewers, and the adversarial breaker—with surface-appropriate quality/cost metrics, confidence bounds, target progress, and PR drill-downs.

Non-goals: emitting `routing.experiments` from `packages/cli` (owned by [cli-and-claude-pilots.md](/quest/m1/experiments/cli-and-claude-pilots.md)) or replacing `#models/reviewers` lifetime tables.

## Plan

Decided 2026-12-15 (maintainer, `/quest-plan`): ✅ surface all active writer, reviewer, and breaker experiments (2-arm and N-arm) directly in `#models/experiments` from the single `@kixel-ai/quest-core` registry (rejected: ad-hoc ClickHouse readout scripts without UI visibility; writer-only cards).

Implementation guidance:

- Generalize `targets(experiment)` in `packages/server/dashboards/routing.ts` to support N-arm experiments (sizing each non-control arm against `control` by its share ratio `arms[arm] / arms[control]`, and sizing `control` to the largest required control N across non-control arms).
- Build surface-aware experiment queries in `packages/server/dashboards/routing.ts`, `queries.ts`, and `pages.ts` reading from the `experiments` maps exposed by [registry-and-ingest.md](/quest/m1/experiments/registry-and-ingest.md):
  - **Writer surface** (`ui_writer_pulls`): preserve existing PR counts, mature 7d/28d escapes with Wilson 95% CI, mean API & `$200/mo` sub-effective cost/merged PR, target N & ETA, actual writers run, and `unknown` assignments.
  - **Reviewer surface** (`ui_reviewer_pulls` + `v_landed`/`v_breakages` for mature 7d escapes): per-arm PRs, rounds, API & `$200/mo` sub-effective $/PR and $/fix, findings/PR, fixed %, refuted %, unique catches/shared PR, wrong-approach PRs, missed bugs / mature 7d escapes (Wilson 95% CI), target N & ETA, and `unknown` assignments for eligible recent PRs without recorded arm.
  - **Breaker surface** (`v_priced_sessions` with `role = 'breaking'` joined to eligible `L`–`XL` PRs + `v_landed`/`v_breakages`): per-arm PRs, added breaker cost/PR, reproduced catches/PR (`breaker_verdict = 'reproduced'`), clean/outage counts, mature 7d escapes (Wilson 95% CI), target N & ETA.
  - Support cell drill-down (`cell = 'arm:<experiment>:<arm>'`) to the underlying PR list for every surface.
- Update `#models/experiments` in `packages/server/dashboards/ui/dashboard.js` to group cards by surface (or badge each card with its surface and active status), display each arm's label, share vs target meter, primary quality + cost metrics, and delta vs control, while keeping thin arms marked clearly.

Tests: ClickHouse query tests in `packages/server/test/routing.test.ts` covering 2-arm writer, 2-arm and 3-arm reviewer, and 2-arm breaker experiments (including concurrent experiments on the same PR and drill-down cells), plus UI rendering tests in `packages/server/test/ui.test.ts`.

## Required

- [Shared declarative experiment registry and multi-experiment ingest](/quest/m1/experiments/registry-and-ingest.md) - provides the shared registry and `experiments` ClickHouse columns/views

## Related

- [Emit multi-experiment routing from CLI and launch Claude review pilots](/quest/m1/experiments/cli-and-claude-pilots.md) - populates reviewer and breaker experiment assignments live
