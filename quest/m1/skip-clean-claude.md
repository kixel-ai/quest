# [M] Skip Claude on XS-M re-reviews after it found nothing

## Goal

On `XS`, `S`, and `M` PRs, once Claude's round on a PR has no findings, later rounds run only Codex on the new changes, and the PR can still pass and land.

Non-goals: changing the first round, skipping Codex, or changing `L` and `XL`, contributor PRs, or `--harness` runs.

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan`): ✅ skip on `XS`–`M` only (rejected: every size, which gives up the second read where escaped bugs cost most; dropping the idea).

Evidence, 14 days to 2026-12-21, all sizes: Claude re-ran 2,228 times after a clean round, was clean again 97% of the time, cost $677 (API list price), and raised 49 findings that were fixed, 9 of them high. Codex re-ran 1,635 times for $732 and raised 74 fixed findings, 15 high, so it stays.

- Carry Claude's last clean round forward, marked unchanged, as a diff-identical replay already does. Record the head it actually read, so the report, the posted run, and `v_pr_review_coverage` never claim Claude read the new head.
- The land gate accepts a carried clean seat only beside a fresh passing Codex round on the head. Check `packages/github/src/review-trust.ts`, the server's run parser, and `quest-land` before changing the record's shape, and expand the server first if it changes.
- Claude runs again when anything but the head changed (the conditions that already start a new session), on `--new`, when the level rises to `L` or `XL`, or when the change touches `.github/workflows/` or `.github/actions/`.
- When Codex cannot run and Neon takes its seat, Claude runs too.
- Ship to every eligible PR rather than as an A/B. Compare fixed findings, cost per PR, and review time before and after with `quest query`.
- Verification: tests for each rerun condition, and that a carried seat alone never certifies a head.
