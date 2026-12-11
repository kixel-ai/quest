# [L] Delete RISK.md and low/medium/high risk classification from quest

## Goal

Remove `RISK.md` parsing/validation, Haiku's `low`/`medium`/`high` LLM risk classification (`CLASSIFIERS`), `--override <tier>` (and its `--reason` coupling), and risk-tier review-level shifting from `quest`, routing review levels directly from PR `Size` + diff-size escalation while preserving external-contributor security passes and hardcoded protected-path guards for `.github/workflows/` and `.github/actions/` across `quest land`, `quest merge --land`, `quest review --carry`, and `land-watch-fix`.

Non-goals: weakening external-contributor security passes (`#1036`, `#1629`), dropping two cross-family review seats or Round 1 peer cross-check/tiebreaking, relaxing protected-path landing/carry/fixer guards on `.github/workflows/` and `.github/actions/`, or retroactively rewriting historical ClickHouse telemetry rows.

## Plan

Decided 2026-12-10 (maintainer, during the `/quest-import` triage interview while discussing PR-body security passes and `RISK.md`; no separate GitHub issue to close, as [#1753](https://github.com/kixel-ai/quest/issues/1753) stays closed by [fork-handoff-no-body-reminder.md](/quest/m0/fork-handoff-no-body-reminder.md), and this quest supersedes the deleted `quest/m1/risk-classifier-value-readout.md` and `quest/m0/telemetry/posted-override.md`):

- ✅ Delete `RISK.md` and `low`/`medium`/`high` risk classification directly rather than waiting on `risk-classifier-value-readout.md` (the 2026-11-28 audit already showed Haiku's risk tier added no significant escape signal once PR size was known, `p ≈ 0.3` over 775 PRs, and every review level already seats two cross-family reviewers; rejected: keeping risk classification until the readout finishes).

Implementation design (`packages/core/src/core/risk.ts`, `packages/core/src/github/review-trust.ts`, `packages/cli/src/models.ts`, `packages/cli/src/review.ts`, `packages/cli/src/review-record.ts`, `packages/cli/src/hold.ts`, `packages/cli/src/status.ts`, `packages/cli/src/land-*.ts`, `packages/cli/src/main.ts`, `packages/server/`, `assets/`, `RISK.md`, `README.md`):

1. **Route review levels by PR size + diff-size escalation only:**
   - Remove `CLASSIFIERS` (Haiku call) and `risk.tier` (`low`/`medium`/`high`) shifting from `quest review`; compute review level directly from `Size` (`XS`..`XL`) + oversized-diff escalation (`packages/cli/src/oversized.ts`) + existing `±1` rung exploration.
   - Remove `RISK.md` parsing/validation/loading from `quest check`, `quest review`, `quest status`, `quest merge`, and `quest land`, and delete `RISK.md` in this repository.
   - Preserve the counted-review landing gate for protected workflow/action edits: keep `unreviewedHigh` (`packages/core/src/github/review-trust.ts:132-161, 501-524`) backed by a hardcoded protected-path list equal to today's `ALWAYS_HIGH` workflow and action paths (`.github/workflows/`, `.github/actions/`), shared by both `hold.ts:218` (`quest land` and `quest merge --land`) and `land-watch-fix.ts` (fixer push boundaries), and retain `test/risk.test.ts` coverage for those protected-path guards.
   - Remove `quest review --override <tier>` and its `--reason` coupling (`packages/cli/src/main.ts:2753, 2845, 2964`); simplify `quest review --carry` and `quest merge` trivial-edit checks so they no longer depend on a `RISK.md` hash or `high`-tier special cases while forbidding trivial-edit carry over the hardcoded protected workflow/action paths.
2. **Telemetry & server compatibility (expand-before-contract):**
   - Keep existing ClickHouse historical columns/views readable for past `risk_tier` rows while making `risk` / `classifier` optional or omitted in new `review_runs` payloads (retiring `quest/m0/telemetry/posted-override.md` and scoping `insight/` dashboards to historical `risk_tier` rows only) so `server-skew` passes cleanly.
3. **Cross-quest alignment, docs, skills, and tests:**
   - [Adversarial breaker](/quest/m1/adversarial-breaker/README.md) eligibility is aligned to PR size (`L`-`XL`) rather than `tier === "high"`, and [insight/routing-view.md](/quest/m1/insight/routing-view.md), [model-check.md](/quest/m1/model-check.md), and [review-range.md](/quest/m2/review-range.md) drop live risk-tier / classifier scope.
   - Update `assets/AGENTS.md`, `assets/skills/{review,merge,iterate,run}.md`, `CONTRIBUTING.md`, and `README.md` to remove `RISK.md` and `low`/`medium`/`high` tier references, and prune obsolete risk-classifier tests.
