# [M] Ingest GitHub workflow_job and workflow_run webhooks into ClickHouse

## Goal

Ingest GitHub `workflow_job` and `workflow_run` webhooks into ClickHouse in `packages/server` with monotonic job-attempt deduplication, admitted-repository scoping, and freshness metadata so `runner-waits` and `quest query` can measure runner queue waits across all admitted repositories and workflows (including `deploy` and uninstrumented workflows) without GitHub REST pagination.

Non-goals: enabling GitHub App permissions/subscriptions in production or running live parity verification (owned by [workflow-job-webhooks-rollout.md](/quest/m1/workflow-job-webhooks-rollout.md)), updating downstream `runner-waits` (tracked in [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105)), or adding per-query GitHub REST polling.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#2044](https://github.com/kixel-ai/quest/issues/2044)):

- ✅ Ingest both `workflow_job` and `workflow_run` webhooks into ClickHouse (rejected: `workflow_job` only, which omits workflow path and trigger `event`; rejected: keeping `runner-waits` on REST with local caching).
- ✅ Scope read visibility via admitted `v_repositories` by immutable `repository_id` (matching `v_breakages`, since `quest_ro` has `GRANT SELECT ON quest.*`).
- ✅ Put the GitHub App rollout and live parity check in its own follow-on quest ([workflow-job-webhooks-rollout.md](/quest/m1/workflow-job-webhooks-rollout.md)) so this server quest lands without a `## Waiting` item.

Implementation guidance:

- **ClickHouse schema and views (`packages/server/migrations/`)**:
  - Add `workflow_jobs` and `workflow_runs` tables keyed by immutable `repository_id` and exact attempt (`(repository_id, run_id, run_attempt, job_id)` for jobs and `(repository_id, run_id, run_attempt)` for runs).
  - Deduplicate `workflow_jobs` monotonically so duplicate or out-of-order deliveries never downgrade a completed job to `in_progress`/`queued` or erase non-null `started_at`, `completed_at`, `runner_group_name`, or `runner_name` fields. Record `repository_id`, `run_id`, `run_attempt`, `job_id`, `workflow_name`, `job_name`, `status`, `conclusion`, nullable `created_at` / `started_at` / `completed_at`, `runner_group_name`, `runner_name`, `labels`, `html_url`, `delivery`, and `ingested_at`; record `workflow_path` (e.g. `.github/workflows/queue.yml`) and trigger `event` (e.g. `push`, `merge_group`) on `workflow_runs`.
  - Expose curated read views (`v_workflow_jobs`) that join `workflow_jobs` to `workflow_runs` on exact `(repository_id, run_id, run_attempt)` (never joining a late job to whichever attempt is latest), resolve current repository names via `v_repository_lookup`, filter to `repository_id IN (SELECT repository_id FROM v_repositories WHERE admitted)`, and keep missing timestamps and run metadata nullable instead of coalescing to zero.
  - Surface webhook arrival and observation freshness (in `ui_ingestion_health` and/or per-stream freshness metadata alongside `redelivery` status) so callers like `runner-waits` can detect ingestion lag or missing repository coverage loudly instead of reporting zero waits.
- **Webhook ingestion (`packages/server/src/shared/webhook.ts`)**:
  - Handle signed `workflow_job` and `workflow_run` deliveries in `apply()` (automatically covered by `packages/server/src/redelivery.ts`'s failed-delivery sweep) and record `repository_names` observations via `observation()` matching `pullEvent`.
  - Check real GitHub payload shapes for original runs, full and partial re-runs, cancellations before runner assignment, and `merge_group` triggers.
- **Tests (`packages/server/test/`)**:
  - Cover `workflow_job` + `workflow_run` ingestion, duplicate and out-of-order delivery merging without downgrading terminal state or losing runner fields, partial reruns and late `workflow_run` arrivals joining on exact `(repository_id, run_id, run_attempt)`, cancellation before assignment (nullable `started_at` / runner fields), repository renames and non-admitted repository exclusion under `quest_ro`, redelivery, and freshness/lag reporting.

## Related

- [Enable GitHub App workflow_job/workflow_run webhooks and verify parity](/quest/m1/workflow-job-webhooks-rollout.md) - enables the App permissions/subscriptions and closes `#2044`
- [kixel-ai/quest#2044](https://github.com/kixel-ai/quest/issues/2044) - closed by the rollout quest once production deliveries and parity verify
- [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105) - downstream `runner-waits` ClickHouse migration (`quest/m1/runner-waits-clickhouse.md`) waiting on `#2044`
