# [S] Fix v_sessions resume joins, twoSeats experiment exclusion, and dead worker parsers

## Goal

Fix ClickHouse `v_sessions` double-counting across `#2810` mixed-lineage upgrades and repository renames, update downstream reviewer/timeline/fleet views to join `v_sessions` via `arrayJoin(snapshots)` instead of `s.session`, exclude `twoSeats` PRs symmetrically before the draw in `packages/cli/src/review/review.ts:337-349`, fix `models-spend.js:116`'s API pricing completeness check, and delete confirmed dead worker parser helpers (`#2655`, `#2784`, `#2777`, `#2684`).

Non-goals: changing `packages/cli/src/review/models.ts`'s active Astra routing before the 4pm reset, removing `GET /ingest/review-decisions` (already owned by [`cli-pr-state-client.md`](/quest/m1/cli-redesign/cli-pr-state-client.md) with its `v0.39.32` host wait), duplicating `v_sessions` branch attribution ([`server-side-session-pull-attribution.md`](/quest/m1/scaling/server-side-session-pull-attribution.md)), or partitioning tables ([`clickhouse-compaction-partitions-ttls-and-mvs.md`](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit): ✅ leave `packages/cli/src/review/models.ts` Astra routing untouched for the 4pm reset, fixing only the `twoSeats -> EXCLUDED` telemetry bug in `review.ts` (and annotating `#2719`'s control-arm bump in [`m-single-opus-readout.md`](/quest/m1/experiments/m-single-opus-readout.md)) alongside the `v_sessions` join and dead-code fixes (rejected: reverting `models.ts` before the 4pm reset).

Implementation:
- **Fix `v_sessions` partitioning and downstream `snapshots` joins (`packages/server/migrations/views/sessions.sql`, `reviews.sql`, `models.sql`, `pulls.sql`, `hosts.sql`, `packages/server/dashboards/pages/system-fleet.ts`, `packages/server/src/health.ts`):**
  - Partition `v_sessions` (`sessions.sql:21-27`) by `(host, repository_id, if(repository_id = 0, repository, ''), start, ...)` so repository renames do not split a resumed session, handle mixed empty-vs-UUID `resume_lineage` across the `#2810` upgrade window without double-counting, and collapse forked resumes cleanly instead of flipping `unrelated = true` and triple-counting the whole partition.
  - Join `v_sessions` via `arrayJoin(snapshots)` (matching `pulls.sql:43`) in `ui_reviewer_pulls` (`reviews.sql:287-291`), `v_review_scores` (`reviews.sql:314-315`), `v_pr_rounds` (`models.sql:153-154`), `ui_pr_timeline`/`ui_pr_lifecycle` (`pulls.sql:34,268`), and `packages/server/dashboards/pages/system-fleet.ts:6,25` so rounds/costs recorded under pre-resume session IDs are never dropped as `incomplete_rounds`.
  - Switch `ui_host_coverage` (`hosts.sql:15`), `v_host_gate_runs`/`v_host_waits` (`hosts.sql:74,201`), and `unpricedModels` (`health.ts:998`) from raw `sessions FINAL` to `v_sessions` (via `snapshots` where joining by session ID), and delete the stale `QUALIFY ... PARTITION BY (harness, host, repository, role, start)` dedup in `runawaySessions` (`health.ts:929-934,958-961`).
- **Fix `twoSeats` symmetric exclusion & dashboard completeness footnote (`packages/cli/src/review/review.ts:337-349`, `packages/server/dashboards/ui/models-spend.js:116`):**
  - In `review.ts:337-349`, evaluate `twoSeats` as a pre-draw eligibility check inside `drawn(at)` (`writerPR && !both && !docsOnly && !twoSeats ? drawExperiment(REVIEW_M_SINGLE_OPUS, drawKey) : EXCLUDED`) so previously two-seat-reviewed PRs record `EXCLUDED` symmetrically across **both** hash arms (`A` and `B`) rather than dropping only arm `B` and biasing control arm `A`.
  - In `packages/server/dashboards/ui/models-spend.js:116`, check `price === "a" ? last.spend_complete : last.sub_spend_complete` so API list-pricing views do not show an "unpriced" footnote when API pricing is 100% complete.
- **Delete confirmed dead worker parsers (`packages/core/src/record.ts:354`, `packages/core/src/reviews.ts:364`):**
  - Delete unused `parseWorkerUpload` and `parseWorkerReviews` and their dead unit tests (leave `GET /ingest/review-decisions` to [`cli-pr-state-client.md`](/quest/m1/cli-redesign/cli-pr-state-client.md), and keep `host_snapshots`/`host_observations` untouched unless `kixel-ai/dotfiles` has zero direct writers).
- **Verification:**
  - ClickHouse integration tests in `packages/server/test/` covering: resumed Claude session across mixed `''`/UUID lineage and repo rename counted once, reviewer round on pre-resume `S1` joined to collapsed `S2` with `incomplete_rounds = 0`, `runawaySessions` preserving parallel `agy` / distinct-lineage Claude sessions, and `models-spend.js` completeness toggle.
  - CLI unit tests in `packages/cli/test/` asserting a `twoSeats` M PR records `EXCLUDED` symmetrically for both arm-`A` and arm-`B` hash keys.
  - Run `just check` (including `server-skew`) and `just test`.

## Related

- [Drop the server's GET /ingest/review-decisions route](/quest/m1/cli-redesign/cli-pr-state-client.md) - owns retiring `GET /ingest/review-decisions` after `v0.39.32` hosts upgrade
- [Match unattributed session branches server-side in ClickHouse and drop host updatedPulls()](/quest/m1/scaling/server-side-session-pull-attribution.md) - also updates `v_sessions`
- [Compact quest_snapshots, partition hot ClickHouse tables with TTLs, and back ui_* views with Materialized Views](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md) - schema and view scaling on the same tables
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - consumes `review-m-single-opus` telemetry
- [Remove server support for decisions, turns, and empty polls once no host sends them](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - sibling legacy endpoint retirement
