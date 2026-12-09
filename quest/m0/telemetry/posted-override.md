# [S] Post the maintainer's tier override with each review run

## Goal

A `quest review` run posted to Kixel Quest records the tier the reviews settled on before a maintainer's `--override`, so `quest usage` and the ClickHouse views tell a reviewer's raise from the maintainer's override on posted PRs, as `## Review` bodies once did with `- Overridden:`.

## Plan

Found by the review of [kixel-ai/quest#1084](https://github.com/kixel-ai/quest/pull/1084): `reviewRun` (`packages/cli/src/review-record.ts`) posts `risk.tier` after `overridden()` (`packages/cli/src/review.ts`) applies the override and drops `Risk.overridden`. So a posted run names the final tier and the classifier's, and `quest usage` reports a posted PR whose tier differs from the classifier's only as changed by a reviewer or the maintainer.

- Add an optional `overridden` tier to `PostedRisk` (`packages/core/src/core/reviews.ts`), a nullable `overridden` column on `review_runs` (`packages/server/migrations`), and its ingest. Deploy the server before releasing a sender that posts it.
- `packages/cli/src/posted-reviews.ts` reads it into `RecordedRisk.overridden`. `quest usage` then counts posted PRs under `raised` and `overridden` again, and keeps `changed` only for runs posted before the field.

Decided 2026-12-08 (maintainer, `/quest-run`): ✅ add the optional `overridden` tier to the review post's wire format and a nullable `overridden` column on `review_runs`, deploying the server before a sender posts it (rejected: leave it out).
