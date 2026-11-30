# [XS] Delete the Runs object

## Goal

The `Runs` Durable Object class, its `RUNS` binding, and its `Handed` type are deleted, with a `deleted_classes` migration in `wrangler.jsonc`.

## Plan

- [#1094](https://github.com/kixel-ai/quest/pull/1094) removed the `runs:taken` handoff in `Repository.#runReads`, its only caller. Objects still on the Worker a deploy back call `Runs.take` and `Runs.forget` for about five minutes after a deploy, so `just check` refuses old callers of a deleted class (`scripts/skew.ts`); it cannot see this one, since its fork point already lacks the handoff.
- Merge no sooner than a day after the successful `deploy` run on `main` that shipped #1094, and link that run in `## Validation`, as `packages/web/migrations/AGENTS.md` requires: by then every object has restarted on a version without the handoff. An idle object shows no invocations, so Workers analytics (`workersInvocationsAdaptive` by `scriptVersion`) showing none on a version that still calls `Runs.take` is only a cross-check.
- Once that deploy succeeds, replace the `## Waiting` item with a `## Scheduled` date a full day past it, in UTC.

## Waiting

- kixel-ai/quest deploy: a successful `deploy` run on `main` that shipped [#1094](https://github.com/kixel-ai/quest/pull/1094); check with `gh run list --workflow deploy --branch main`
