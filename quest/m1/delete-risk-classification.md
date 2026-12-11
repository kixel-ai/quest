# [L] Delete RISK.md and low/medium/high risk classification from quest

## Goal

Remove `RISK.md` parsing/validation, Haiku's `low`/`medium`/`high` LLM risk classification (`CLASSIFIERS`), `--risk` overrides, and risk-tier review-level shifting from `quest`, routing review levels directly from PR `Size` + diff-size escalation while preserving external-contributor security passes and protected-path guards for `quest land`.

Non-goals: weakening external-contributor security passes (`#1036`, `#1629`), dropping two cross-family review seats or Round 1 peer cross-check/tiebreaking, removing `land-watch-fix`'s protected-path guards (`.github/`, `flake.nix`, etc.), or retroactively rewriting historical ClickHouse telemetry rows.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1753](https://github.com/kixel-ai/quest/issues/1753), superseding `quest/m1/risk-classifier-value-readout.md` which was deleted):

- ✅ Delete `RISK.md` and `low`/`medium`/`high` risk classification directly rather than waiting on `risk-classifier-value-readout.md` (the 2026-11-28 audit already showed Haiku's risk tier added no significant escape signal once PR size was known, `p ≈ 0.3` over 775 PRs, and every review level already seats two cross-family reviewers; rejected: keeping risk classification until the readout finishes).

Implementation design (`packages/core/src/core/risk.ts`, `packages/cli/src/models.ts`, `packages/cli/src/review.ts`, `packages/cli/src/review-record.ts`, `packages/cli/src/status.ts`, `packages/cli/src/land-*.ts`, `packages/cli/src/main.ts`, `packages/server/`, `assets/`, `RISK.md`, `README.md`):

1. **Route review levels by PR size + diff-size escalation only:**
   - Remove `CLASSIFIERS` (Haiku call) and `risk.tier` (`low`/`medium`/`high`) shifting from `quest review`; compute review level directly from `Size` (`XS`..`XL`) + oversized-diff escalation (`packages/cli/src/oversized.ts`) + existing `±1` rung exploration.
   - Remove `RISK.md` validation/loading from `quest check`, `quest review`, `quest status`, `quest merge`, and `quest land`, keeping a minimal hardcoded/explicit protected-path list strictly where `land-watch-fix` needs it for fixer push boundaries (and retaining `test/risk.test.ts` coverage only for any surviving glob/protected-path helpers).
   - Remove `--risk` CLI flags and `RISK.md` in this repo; simplify `quest review --carry` and `quest merge` trivial-edit checks so they no longer depend on a `RISK.md` hash or `high`-tier special cases (deciding cleanly whether trivial-edit carry applies uniformly or uses protected paths).
2. **Telemetry & server compatibility (expand-before-contract):**
   - Keep existing ClickHouse historical columns/views readable for past `risk_tier` rows while making `risk` / `classifier` optional or omitted in new `review_runs` payloads so server skew checks pass cleanly.
3. **Docs, skills, and tests:**
   - Update `assets/AGENTS.md`, `assets/skills/{review,merge,iterate,run}.md`, `CONTRIBUTING.md`, and `README.md` to remove `RISK.md` and `low`/`medium`/`high` tier references, and prune obsolete risk-classifier tests.
