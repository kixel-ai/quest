# [L] Roll out coverage-indexed Test Impact Analysis in quest test

## Goal

Integrate coverage-indexed Test Impact Analysis (`quest tia`) into `quest test` for both local dev (`just test` / `just gate`) and the `main` merge queue (`gate` tier), using the storage contract, `base_sha`-anchored diff coordinates, and conservative fallback rules proven by [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md), while keeping full affected-crate/package suites on `stable` (`release-gate`) and 6h nightlies.

Non-goals: skipping compilation or typechecking of affected dependents, reusing `TaskResult`'s `junit.xml`/`metrics.json`-only pass wire for coverage indices, using TIA on `stable` / `release-gate` / `nightly`, or starting implementation before the spike clears >80% test CPU savings and >99% point-estimate defect recall.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker trim):

- ✅ Target both local dev (`just test` / `just gate`) and the `main` merge queue (`gate` tier) once the spike clears >80% savings and >99% point-estimate recall, keeping full affected-crate coverage on `stable` and 6h `main -> stable` nightlies; keep detailed storage/wire/fallback design deferred until the spike writes its measured findings here (rejected: local-only TIA with no merge-queue speedup; pre-specifying speculative wire details before the spike measures index sizes and fallback rates).

## Required

- [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md) - must confirm >80% test CPU savings, >99% point-estimate defect recall, and specify the concrete coverage-index storage and fallback rules here

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares the OIDC write / org-token read auth model in `packages/cache`
