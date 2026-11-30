# [S] Drop the record views and the Runs object from D1

## Goal

D1 no longer has the record views that moved into each repository's `Repository` DO: `closed_pulls`, `runs`, `run_pulls`, `review_runs`, `review_rounds`, `review_findings`, `quest_days`, `session_records`, `session_pulls`, `session_models`, `session_times`, `breakages`, `review_records`, `workflow_series`, `workflow_points`, `workflow_versions`, and `workflow_marks`.
The `Runs` Durable Object class is deleted.
Nothing reads them from D1 any more, the seeds included.

## Plan

- The deploy that shipped the earlier change succeeded at 2026-11-27 14:52 UTC: the source repository Link it in `## Validation`; `## Scheduled` holds the quest a full day past it, in UTC as the dashboard compares dates.
- Start only after a successful `deploy` run on `main` shipped the `records` child's PR, and link that run in `## Validation`, as `migrations/AGENTS.md` requires.
- Start no sooner than a day after that deploy, so every repository's object has derived its views and taken the `Runs` object's queue (`runs:taken`) at its first sweeps.
- A repository's object derives the rows from before the raw store from the log's seeds, which `raw.seed` copied from D1. A log seeded before the drop keeps them; check that every `repository/<id>` and the `posts` log holds its seeds (`Log.tables`) before dropping, and make `raw.seed` of these tables refuse rather than read a dropped table.
- Delete the `runs:taken` handoff in `Repository.#runReads` one deploy before `Runs.take` and `Runs.forget`, the `Runs` class, and its `RUNS` binding, with a `deleted_classes` migration in `wrangler.jsonc`: objects still on the old version call the class for about five minutes after a deploy, so `just check` refuses old callers of a deleted class (`scripts/skew.ts`). Keep the binding until the class goes.
  Merge the PR deleting `Runs` no sooner than a day after the deploy removing the handoff, as this quest's other steps wait, so every object has restarted on a version without it; an idle object shows no invocations, so Workers analytics (`workersInvocationsAdaptive` by `scriptVersion`) showing none on a version that still calls `Runs.take` is only a cross-check. `just check` cannot see this, since its fork point already lacks the handoff.
- Delete `workflow.copySnapshots`, which copies each repository's daily workflow snapshots from D1 at its object's first derivation (`raw:derived`); check that every indexed repository's object has set it before dropping.
- Add a migration dropping the 17 tables with their indexes and triggers, the `workflow_drop` trigger on `closed_pulls` and the `session_owners_*` triggers on `session_records` included. `session_owners` stays: the posts log derives it in D1.

## Scheduled

- 2026-11-29 - a day after the deploy, so every repository's object has finished its first derivation
