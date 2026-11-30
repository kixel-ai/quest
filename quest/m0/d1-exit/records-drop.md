# [S] Drop the record views and the Runs object from D1

## Goal

D1 no longer has the record views that moved into each repository's `Repository` DO: `closed_pulls`, `runs`, `run_pulls`, `review_runs`, `review_rounds`, `review_findings`, `quest_days`, `session_records`, `session_pulls`, `session_models`, `session_times`, `breakages`, `review_records`, `workflow_series`, `workflow_points`, `workflow_versions`, and `workflow_marks`.
The `Runs` Durable Object class, its `RUNS` binding, and its `Handed` type are deleted, with a `deleted_classes` migration in `wrangler.jsonc`.

## Plan

- [#1094](https://github.com/kixel-ai/quest/pull/1094) removed the reads of these tables that must stop a deploy before the drop (`workflow.copySnapshots`, and `raw.seed` of a table D1 dropped, marked `gone`) and the `runs:taken` handoff, the only caller of `Runs.take` and `Runs.forget`. Its body records the pre-drop checks of Workers Logs.
- Merge no sooner than a day after the successful `deploy` run on `main` that shipped #1094, and link that run in `## Validation`, as `packages/web/migrations/AGENTS.md` requires: the drop then works with the Worker a deploy back, and every object has restarted on a version without the handoff. `just check`'s skew check cannot see the handoff, since its fork point already lacks it; Workers analytics (`workersInvocationsAdaptive` by `scriptVersion`) showing no invocations on a version that still calls `Runs.take` is only a cross-check.
- Before dropping, list the repository IDs D1's record tables hold rows of, `repositories` or not, and check each has a `log/repository/<id>/` log in R2 holding its seeds: a repository uninstalled before the raw store may hold rows no log has, which the drop loses.
  If any lacks one, `just rebuild` seeds its log while `views.rebuild` still finds it in those tables; delete that union in the drop's PR; an admin's rebuild on the Worker a deploy back then fails until the deploy finishes.
- Before dropping, list the repository IDs D1's daily workflow snapshots (`workflow_points` with `pull IS NULL` on a `ship` series) belong to that `repositories` no longer holds: no log holds snapshots, and #1094 removed their copy at an object's first derivation, so the drop loses an uninstalled repository's history. Ask before dropping if any are listed.
- Add a migration dropping the 17 tables with their indexes and triggers, and the `workflow_drop` trigger on `queue_drops`, which writes `workflow_marks`. `session_owners` stays: the posts log derives it in D1. A draft is in #1094's history.
- Once that deploy succeeds, replace the `## Waiting` item with a `## Scheduled` date a full day past it, in UTC.

## Waiting

- kixel-ai/quest deploy: a successful `deploy` run on `main` that shipped [#1094](https://github.com/kixel-ai/quest/pull/1094); check with `gh run list --workflow deploy --branch main`
