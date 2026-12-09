# [S] Read posted reviews and writers across repository renames

## Goal

`quest usage`'s posted-review read and the writer read behind `quest iterate` and `quest review` find a renamed or transferred repository's rows posted under its former name, so its earlier PRs keep their tier, reviewers, and writers.

## Plan

Found by the review of [kixel-ai/quest#1084](https://github.com/kixel-ai/quest/pull/1084). Both `packages/cli/src/posted-reviews.ts` and `packages/cli/src/writers.ts` filter on `repository = '<current owner/repo>'`. `review_runs`, `review_rounds`, and `finding_outcomes` carry `repository_id`, and `v_review_rounds` resolves names through `v_repository_lookup`. But `review_findings`, `finding_supersessions`, `v_finding_outcomes`, and `v_sessions` read by name only.

- Expose the resolved repository ID on `v_finding_outcomes` and `v_sessions` (or add views for runs) as `v_review_rounds` does, then filter both readers by the GitHub repository ID that `upstream()` resolves.
- Tests: a PR posted under a former name reads back under the current one in `quest usage`, and its writers in `knownWriters`.
