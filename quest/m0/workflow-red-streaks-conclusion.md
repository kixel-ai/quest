# [S] Base workflow red streaks on run conclusion with legacy job fallback

## Goal

Red streaks use GitHub's own run conclusion, including runs that never started a job, and fall back to jobs for older rows.

Non-goals: backfilling historical `workflow_runs` rows from the GitHub API or changing the `/api/health` response schema.

## Plan

- Maintainer (2026-12-24): ✅ Store workflow run conclusion, name, and URL (new DB migration 0011) and group by workflow path so tolerated job failures on green runs no longer count as red while jobless failed runs do, falling back to jobs for older rows (rejected: storing conclusion only).

Implementation:

- Add migration `packages/server/migrations/0011_*.sql` to add nullable `conclusion`, `name`, and `url` columns to `workflow_runs`, leaving the applied baseline `packages/server/migrations/0001_schema.sql` untouched (`packages/server/src/migrate.ts` checksums applied migrations).
- In `packages/server/src/shared/webhook.ts` (`:148-176`), store `conclusion`, `name`, and `url` (`html_url`) from `workflow_run` webhook payloads when inserting into `workflow_runs`.
- In `packages/server/src/health.ts` (`:500-545`), base `workflowRedStreaks` on `workflow_runs FINAL`, treating `conclusion IN ('failure', 'timed_out', 'startup_failure')` as red, grouping streaks by workflow path, and falling back to `v_workflow_jobs` for legacy rows where `conclusion IS NULL` (including workflow name and URL).
- Preserve latest-attempt and idempotency semantics:
  - Distinguish legacy null-conclusion rows from actual `success` so tolerated job failures (such as `.github/workflows/platform.yml:455`'s `continue-on-error: true` post job) on a `success` run do not trigger false red streaks, while jobless `startup_failure` / `failure` runs do.
  - Never clear a completed conclusion when an in-progress rerun arrives; only the latest completed attempt counts.
  - Prevent late webhook deliveries for older attempts or earlier states from overwriting a newer completed conclusion.
- Verification: extend `packages/server/test/health.test.ts` (`:860-900`) and webhook tests to cover a tolerated failed job on a green run, a jobless `startup_failure` (and jobless `failure`), skipped/cancelled runs, partial/in-progress reruns and late out-of-order deliveries, and legacy null-conclusion rows falling back to jobs.

## Closes

- [#2382](https://github.com/kixel-ai/quest/issues/2382)

## Related

- [kixel-ai/dotfiles#1367](https://github.com/kixel-ai/dotfiles/issues/1367) - downstream alert consumer of `/api/health` workflow red streaks
