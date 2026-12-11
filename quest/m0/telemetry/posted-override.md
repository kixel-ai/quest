# [S] Post the maintainer's tier override with each review run

## Goal

A `quest review` run posted to Kixel Quest names the tier the reviews settled on before a maintainer's `--override`, so `quest usage` and the ClickHouse views tell a reviewer's raise from the maintainer's override on posted PRs.

## Plan

[kixel-ai/quest#1730](https://github.com/kixel-ai/quest/pull/1730) taught the server and the Worker the optional `risk.overridden` field (`PostedRisk` in `packages/core/src/core/reviews.ts`, `review_runs.overridden`) before any sender posts it, as server-skew requires. Decided 2026-12-08 (maintainer, `/quest-run`): ✅ add the optional `overridden` tier to the wire format and a nullable `overridden` column on `review_runs`, deploying receivers before a sender posts it (rejected: leave it out).

- In `reviewRun` (`packages/cli/src/review-record.ts`), post `overridden: risk.overridden ?? null`.
- `packages/cli/src/posted-reviews.ts` selects `review_runs.overridden` (the tier before any override, equal to `tier` where none; null on a run posted before senders said) into `RecordedRisk.overridden`. `quest usage` then counts posted PRs under `raised` and `overridden`, and keeps `changed` only for runs posted before the field. Name the per-PR flag apart from `Usage.unattributed`. Querying the column before the migration runs fails every report, so this too waits for the deploy.
- Limit the README's and `quest usage --help`'s "posts never say who changed the tier" to runs posted before the field.
- Drop `overridden` from `Unsent` and `runs.risk.overridden` from `Unemitted` in `packages/server/test/wire.ts`, and give the canonical reviews payload an `overridden` tier.

## Waiting

- Maintainer (action): apply the ClickHouse migration adding `review_runs.overridden`, deploy the visibility server built from a commit containing [kixel-ai/quest#1730](https://github.com/kixel-ai/quest/pull/1730), and run `just deploy` for the legacy Worker from such a commit (it no longer deploys from `main` on its own, and `quest review` posts to its `/reviews`, whose strict parser refuses the field until then). Verify `quest query "SELECT count() FROM system.columns WHERE table = 'review_runs' AND name = 'overridden'"` returns 1, and that both `POST /ingest/reviews` and the Worker's `POST /reviews` answer 2xx to a run whose `risk.overridden` is null.
