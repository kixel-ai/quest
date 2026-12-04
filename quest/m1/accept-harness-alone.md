# [XS] Accept findings from rounds a lone --harness reviewer ran

## Goal

`quest review --accept` requires the same seats the accepted rounds ran under. Rounds run by `--harness`'s reviewer alone accept with that reviewer, as such a run can already pass the head. A run of the level's reviewers still needs every seat its level has before acceptance.

## Plan

Decided 2026-12-03 (maintainer, `/quest-import` of [#1336](https://github.com/kixel-ai/quest/issues/1336)): ✅ acceptance follows the policy the rounds ran under (rejected: only improving the error text; close).

A repository whose instructions name one reviewer (for example kixel-ai/rust2's `quest review --harness codex`) can pass a level-L head with that reviewer alone (`review.ts`: "A named reviewer runs alone, as for a repository whose instructions name its own"), but `--accept` refuses with `a head at level L needs its second reviewer's round before its findings are accepted`, because it checks `EXTRA_SEATS` against the level's `REVIEWS[needed].seats` regardless of how the rounds ran.

- Record on each round whether it ran under `--harness` alone (for example `alone: true`). A ladder run's first pick is unseated too, so a missing `seat` can't tell them apart: a PR reviewed by the ladder at a one-seat level and then resized or re-tiered to L must still refuse.
- In the `--accept` branch of `packages/cli/src/review.ts`, skip the missing-seat check only when every accepting round carries that flag, matching what a passing run of that reviewer requires. Don't infer the exception from which harness happened to run.
- Keep every other acceptance check: same head, merge base, base ref, and PR body.

Tests: rounds by `--harness codex` alone at level L record an acceptance on the same head; level-L rounds from the ladder missing their second seat still refuse, including ladder rounds run at a one-seat level before a resize to L.

## Closes

- [#1336](https://github.com/kixel-ai/quest/issues/1336)
