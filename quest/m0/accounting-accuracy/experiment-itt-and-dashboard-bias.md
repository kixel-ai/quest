# [M] Enforce writer A/B ITT attribution and fix routing dashboard bias

## Goal

Preserve strict Intention-to-Treat attribution when writer A/B sessions fall through to backup models, give writer cohorts independent per-cohort hash prefixes, keep intentionally non-enrolled starts out of `arm = 'unknown'`, price open writer PRs consistently in `sub_per_pr_usd`, and eliminate `maxMap` arm tie-bias and multi-row PR/escape double-counting in `packages/server/dashboards/routing.ts`.

Non-goals: launching or retiring specific experiments (owned by experiments-opus-effort-and-m-single-seat.md) or changing model ladders.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after Dark Matter accounting audit): ✅ enforce strict Intention-to-Treat attribution by keeping `--arm` and `--cohort` on every fallback entry in `withRoutes` alongside `--passed`, and separating intentionally excluded starts (`cleared_wait`, `advice`) from `arm = 'unknown'` (rejected: per-protocol drop of fallback PRs out of their randomized arm).

- **Retain A/B enrollment across writer fall-throughs (`packages/cli/src/pr/next/route.ts`, `packages/cli/src/pr/next/plan.ts`)**:
  - In `withRoutes` (`route.ts`), attach `{ arm, cohort }` to **every** model entry in `models` (not only `i === 0`), so a coordinator falling through from a rate-limited/unavailable primary model to a backup keeps the PR in its randomized arm while `routing.passed` marks `fell_through = true`.
  - Keep intentionally non-enrolled starts (`cleared_wait` in `plan.ts`, `role === "advice"` in `packages/cli/src/review/models.ts`) visibly distinguishable so `routing.ts` does not report them as instrumentation dropouts in `arm = 'unknown'` (e.g., record/check quest role or exclusion metadata rather than bucketing every `quest IS NOT NULL` PR into `unknown`).
- **Use independent per-cohort hashes in `writer()` (`packages/core/src/experiments.ts`)**:
  - Change `writer()` to set `hashPrefix: id` by default (matching `reviewer()` and `AGENTS.md`'s independent-hash rule), preserving explicit `hashPrefix: ""` overrides only on ended historical cohorts in `ENDED_EXPERIMENTS` whose recorded assignments predated prefixed hashing. Update `packages/cli/test/experiments.test.ts` to assert non-empty distinct `hashPrefix` values across all active experiments.
- **Fix open-PR subscription cost deflation in `routing.ts` (`packages/server/dashboards/routing.ts`)**:
  - Rework the `subscriptions` CTE to read model-priced subscription spend across **all** PRs (open and ended) directly from `v_priced_sessions` (mirroring `v_pr_cost`), instead of reading ended-only `v_wasted_spend`.
  - Remove the `(surface!='writer' OR landed_at IS NOT NULL)` exemption in `sub_usd_complete` so `sub_per_pr_usd` and `sub_usd_complete` cover the exact same PR set.
- **Fix reviewer draw merging, eligibility window, and cell double-counting (`packages/server/dashboards/routing.ts`, `packages/server/migrations/views/reviews.sql`)**:
  - In `reviewed` (`routing.ts`), merge seat experiment maps by earliest session start (`minMap` over `(start, session, arm)`) instead of lexicographic `maxMap(experiments)`, and set `started_at` to the PR's earliest review session start (falling back to `p.opened_at`) rather than `p.opened_at` alone.
  - In `reviewers()` (`routing.ts`), compute `prs` via `uniqExact(repository_id, repository, number)` and attribute `missed_bugs` once per distinct PR in each cell (or collapse per-PR seat rows before summing `missed_bugs`) so backup model fallbacks or review-level upgrades within a seat never double-count PRs or missed escapes.
- **Verification**: add unit tests in `packages/cli/test/{next,experiments}.test.ts` and ClickHouse dashboard tests in `packages/server/test/` covering fallback ITT retention, independent writer hashes, open writer PR `sub_per_pr_usd` completeness, earliest-draw merge, and multi-model-seat `missed_bugs` deduplication; run `just check` and `just test`.

## Related

- [Read out the Opus 5.6 writer effort-down experiment](/quest/m1/experiments/writer-opus-effort-down-readout.md) - primary consumer of writer ITT readouts
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - primary consumer of reviewer readouts
- [Preserve Claude resume metadata in v_sessions and fix ClickHouse cost and review views](/quest/m0/accounting-accuracy/session-resume-and-view-dedup.md) - feeds `v_sessions`, `ui_writer_pulls`, and `ui_reviewer_pulls`
