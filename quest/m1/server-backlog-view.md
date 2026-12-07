# [M] Add per-repository Backlog table (untriaged issues and open PR counts) to packages/server

## Goal

Add a per-repository Backlog view to `packages/server` (ClickHouse + web UI) displaying untriaged open issues (lacking the `quest` label) and mutually exclusive open PR counts (Draft, Ready, Merging) with drill-down lists, built on webhooks, `sync-tree` seeding, and on-demand cached queries after legacy Worker retirement.

Non-goals: porting the retiring `packages/web` Worker's periodic reconcile polling loop, modifying `packages/web`, or introducing new 1-minute refreshable materialized views.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`, recorded in [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md)): ✅ stop investing in `packages/web`, closed draft [kixel-ai/quest#1456](https://github.com/kixel-ai/quest/pull/1456), and track the Backlog table for `packages/server` post-cutover in [kixel-ai/quest#1516](https://github.com/kixel-ai/quest/issues/1516).

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1516](https://github.com/kixel-ai/quest/issues/1516)): ✅ classify open PRs into mutually exclusive `Draft` (`draft = true`), `Merging` (queued/testing in `quest land` via `queue_events`, or `auto_merge` enabled via PR webhooks), and `Ready` (all other open PRs) (rejected: using only `quest land` `queue_events`, which misses GitHub native merge queue / `auto_merge`).

Implementation notes:

- **GitHub App & webhook ingestion (`packages/server/src/shared/webhook.ts`, `packages/server/src/rows.ts`):**
  - Ensure the `kixel-quest` GitHub App subscribes to `issues` events (note if a maintainer App-permission step is needed) and handle `issues` webhooks (opened, edited, closed, reopened, labeled, unlabeled, deleted, transferred) in `webhook.ts`, storing issue state and labels keyed by stable repository identity while keeping PRs strictly separate from issues.
  - Capture `pull_request.auto_merge` state in `pullRow()` (`webhook.ts:28-56`) and persist it on `pulls` / `v_open_prs` (alongside `draft`, which `v_open_prs` already carries).
- **Initial seeding (`packages/server/src/shared/sync-tree.ts`):**
  - Seed open issues (and `auto_merge` on open PRs) during `quest sync-tree` without adding any periodic reconcile cron (`quest/m0/visibility/README.md`).
- **Queries & UI (`packages/server/src/ui/`):**
  - Expose the per-repository Backlog summary (untriaged open issues without the `quest` label, plus mutually exclusive Draft / Ready / Merging PR counts) and drill-down lists using the on-demand cached query path from [Replace ui_* refreshable materialized views with on-demand cached queries](/quest/m0/server-ui-on-demand.md), preserving data-freshness indicators.
- **Verification:** test counts and drill-downs agree across issue open/reopen/label/unlabel/close, repo rename, PR draft/ready toggles, `auto_merge`, and `quest land` `queue_events` transitions, and spot-check a real repository against GitHub.

## Required

- [Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing](/quest/m0/visibility/retire-cf-worker.md) - runs post-cutover per 2026-12-06 decision
- [Replace ui_* refreshable materialized views with on-demand cached queries](/quest/m0/server-ui-on-demand.md) - builds the Backlog panel on the on-demand cached query path instead of a refreshable MV

## Closes

- [#1516](https://github.com/kixel-ai/quest/issues/1516)
