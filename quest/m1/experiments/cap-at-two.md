# [M] Cap experiments at one writer and one reviewer question

## Goal

At most one writer question and one reviewer question run as experiments at a time, and a test fails when a change adds another. Opus 5.6 against Astra (`m-opus-astra`, `l-opus-astra`, `xl-opus-astra`) and `claude-ask` keep running. The other pilots end at their current majority setting.

Non-goals: changing which model leads any ladder, or deleting past experiment records.

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan`): ✅ cap at two, enforced by a test (rejected: ending the four without a cap; keeping all eight). This amends the A/B default in `AGENTS.md`.

Evidence: `packages/cli/src/models.ts` changed in 59 commits between 2026-11-23 and 12-21, and several cohorts ended with one to three sessions in an arm. Telling a 7% escape rate from 5% needs about 2,200 PRs in each arm (80% power, 5% significance). At about 1,050 `M` PRs every two weeks, a 25% arm takes roughly four months.

- End `review-shift-down` at the nominal level, `review-astra-effort` at the lower efforts `REVIEWS` already lists (dropping `CONTROL_REVIEW_ASTRA`), and `dispute-medium` at medium. If `early-advise` still exists, end it at its treatment setting. [third-failure-advice.md](/quest/m0/third-failure-advice.md) replaces it.
- Give `Experiment` a `question` field that the three size cohorts share, and assert in `test/experiments.test.ts` that each surface has at most one distinct question.
- Replace the A/B bullet in `AGENTS.md` with: "Run at most one writer and one reviewer experiment question at a time (`test/experiments.test.ts` enforces it), split 75/25 by an independent hash. End one before adding another, and ship other routing changes directly. Judge them on cost, rounds, and fixed findings, since escapes need thousands of PRs per arm."
- Remove ended pilots from README, `--help`, and `assets/skills/review.md`. Keep server ingestion and views reading past assignments.
- Verification: `just check`, `just test`, and the experiment panel still showing ended cohorts' history.

## Related

- [Read out the Claude review pilot](/quest/m1/experiments/claude-review-readout.md) - the reviewer question that keeps running
