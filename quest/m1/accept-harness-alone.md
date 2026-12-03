# [XS] Accept findings from rounds a lone --harness reviewer ran

## Goal

`quest review --accept` requires the same seats the accepted rounds ran under. Rounds run by `--harness`'s reviewer alone accept with that reviewer, as such a run can already pass the head. A run of the level's reviewers still needs every seat its level has before acceptance.

## Plan

Decided 2026-12-03 (maintainer, `/quest-import` of [#1336](https://github.com/kixel-ai/quest/issues/1336)): ✅ acceptance follows the policy the rounds ran under (rejected: only improving the error text; close).

A repository whose instructions name one reviewer (for example kixel-ai/rust2's `quest review --harness codex`) can pass a level-L head with that reviewer alone (`review.ts`: "A named reviewer runs alone, as for a repository whose instructions name its own"), but `--accept` refuses with `a head at level L needs its second reviewer's round before its findings are accepted`, because it checks `EXTRA_SEATS` against the level's `REVIEWS[needed].seats` regardless of how the rounds ran.

- In the `--accept` branch of `packages/cli/src/review.ts`, skip the missing-seat check when every accepting session ran without a seat (a lone `--harness` pick), matching what a passing run of that reviewer requires. Don't infer the exception from which harness happened to run.
- Keep every other acceptance check: same head, merge base, base ref, and PR body.

Tests: rounds by `--harness codex` alone at level L record an acceptance on the same head; level-L rounds from the ladder missing their second seat still refuse.

## Closes

- [#1336](https://github.com/kixel-ai/quest/issues/1336)
