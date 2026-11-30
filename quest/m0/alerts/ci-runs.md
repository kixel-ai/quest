# [M] Detect failed scheduled, nightly, and release workflow runs across all installed repos

## Goal

Whenever a scheduled (`schedule`), nightly, or release/deploy GitHub Actions workflow run fails or times out on an installed repository, Kixel Quest automatically opens or updates an alert incident in the `alerts` store, and auto-resolves it when a subsequent run of that same workflow succeeds on the default branch. Every installed repository's nightlies and release workflows are monitored automatically without per-repo `alert.yml` workflows or manual cron jobs.

Non-goals: alerting on pull-request runs (those belong to the PR and merge queue), alerting on `cancelled` runs or jobs killed by runner preemption, or dispatching triage agents in `m0` (covered by [alert triage](/quest/m1/alert-triage.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Detect failed scheduled, nightly, and release runs directly inside `kixel.quest` from its GitHub webhook and run index across every installed repository (rejected: requiring per-repo workflows to `POST /alerts`; waiting for [coalesced nightlies](/quest/m1/ci/nightly-release.md)).

Implementation notes:

- **Webhook & run-index hook (`packages/web/src/webhook.ts`, `packages/web/src/repository.ts`):**
  - Subscribe to and handle `workflow_run` (or reuse the completed-run ingestion already triggered by `check_suite` and reconciliation sweeps) so failed/timed-out runs outside pull requests are noticed promptly without extra GitHub API fan-out.
  - Filter to non-PR runs that matter operationally: `event = 'schedule'`, default-branch/release-branch/tag `push` or `workflow_dispatch` runs for release/deploy/nightly workflows, and conclusions `failure` or `timed_out`.
  - Exclude `cancelled` runs and runs whose failing jobs were all cancelled or exited 143/129 (killed runner), matching the killed-runner distinction in [open breaks](/quest/m0/open-breaks.md).
- **Fingerprint & severity mapping:**
  - Fingerprint deterministically by `(workflow_id)` (or `(workflow_id, head_branch)` for branch-scoped release/nightly workflows) so consecutive nightly failures collapse into one open incident with updated failing run URL, commit SHA, and failing job names/excerpts.
  - Default severity: `warning` for scheduled/nightly test suites and `critical` for release/deploy workflow failures on protected branches or tags (overridable later by `quest.toml` metadata when [coalesced nightlies](/quest/m1/ci/nightly-release.md) lands).
- **Auto-resolution:**
  - When a later completed run of the same `(repository_id, workflow_id)` on the default branch finishes with `conclusion = 'success'`, automatically resolve the open incident with a link to the passing run.
- **Unification with `quest.toml` CI:**
  - Keep the incident helper reusable so [coalesced nightlies](/quest/m1/ci/nightly-release.md) and [deploy sandboxes](/quest/m1/ci/deploy.md) emit into the same `alerts` table once they land.

Tests: against a fake GitHub and local Worker, a failed `schedule` `workflow_run` on an installed repository opens one `warning` alert naming the workflow, failing jobs, commit SHA, and run URL; a second consecutive nightly failure increments the same incident's `hit_count` instead of creating a duplicate; a `cancelled` or runner-killed run opens no alert; a failed pull-request run opens no alert; a failed release workflow on a tag/default branch opens a `critical` alert; and a subsequent passing run of the same scheduled workflow auto-resolves the open incident.

## Required

- [Structured alert ingestion, scoped keys, and deduplication](/quest/m0/alerts/ingest.md) - `alerts` incident store and R2 raw log

## Related

- [Count a break on main while main is still red](/quest/m0/open-breaks.md) - shared killed-runner job classification
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - future `quest.toml` nightly runner emitting into the same alert store
