# [S] Fix review-post repository ID rejection on packages/server

## Goal

`quest review` records every passing review run to `POST /ingest/reviews` on `packages/server` without failing with `HTTP 400: malformed review post: the post's repository ID`, including on PRs that delete quest files and close issues, while keeping GitHub repository ID validation strict on ingest.

Non-goals: relaxing server-side `repositoryId` validation, reporting a passing `quest review` commit status before the record is accepted, or logging credentials or whole review posts in errors.

## Plan

Reproduced on two PRs deleting quest files and closing issues ([kixel-ai/quest#1487](https://github.com/kixel-ai/quest/issues/1487)): `POST /ingest/reviews` rejected the post from `packages/core/src/core/reviews.ts` (`parseReviews`, `pull(value.repositoryId, "the post's repository ID")`), leaving the PR's `quest review` status at `failure` and blocking merge.

- First check CLI and server version parity on the failing hosts: current `packages/cli/src/review-record.ts` already calls `parseReviews(upload)` locally before posting, so compare the installed CLI revision against the deployed `packages/server` revision (and inspect `url.endsWith("/ingest")` body stripping in `postReviews` plus any version skew) and re-test on the upgraded CLI before changing ID generation.
- If the upgraded CLI and deployed server still reproduce the error, compare the serialized review post built by `packages/cli/src/review-record.ts` on a PR that deletes its quest file against `parseReviews` and `packages/server/src/ingest.ts`, and fix the root cause without weakening [kixel-ai/quest#1370](https://github.com/kixel-ai/quest/pull/1370)'s GitHub repository ID authority.
- Make the validation error distinguish absent, malformed, and mismatched repository IDs (naming what was seen vs expected without logging credentials or full bodies).
- Add regression tests covering a PR that deletes a quest file and closes an issue, plus a wrong-repository negative control that still rejects.

## Closes

- [#1487](https://github.com/kixel-ai/quest/issues/1487)
