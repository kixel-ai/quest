# [M] Detect failed scheduled, nightly, and release workflow runs across all installed repos

## Goal

Whenever a scheduled (`schedule`), nightly, or release/deploy GitHub Actions workflow run fails, times out, or hits `startup_failure` on an installed repository, Kixel Quest automatically opens or updates an alert incident in that repository's `alerts` store (reusing `packages/web/src/release.ts`'s `scheduled()` and `stillScheduled()` logic and [open breaks](/quest/m0/open-breaks.md)'s killed-runner classifier), and auto-resolves it when a subsequent run or rerun of that same `(workflow_id, event, target)` succeeds, when a `schedule` workflow is unscheduled/disabled/deleted, or when a non-scheduled workflow is disabled/deleted. Every installed repository's nightlies and release workflows are monitored automatically without per-repo `alert.yml` workflows or manual cron jobs.

Non-goals: alerting on pull-request runs (those belong to the PR and merge queue), alerting on `cancelled` runs or jobs killed by runner preemption, duplicating incidents for runs Kixel Quest itself dispatched under [coalesced nightlies](/quest/m1/ci/nightly-release.md) or [deploy sandboxes](/quest/m1/ci/deploy.md), or dispatching triage agents in `m0` (covered by [alert triage](/quest/m1/alert-triage.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Detect failed scheduled, nightly, and release runs directly inside `kixel.quest` from its GitHub webhook and run index across every installed repository (rejected: requiring per-repo workflows to `POST /alerts`; waiting for [coalesced nightlies](/quest/m1/ci/nightly-release.md)).

Implementation notes:

- **Webhook & run-index hook (`packages/web/src/webhook.ts`, `packages/web/src/repository.ts`, `packages/web/src/release.ts`):**
  - Subscribe to and handle `workflow_run` (alongside the existing completed-run ingestion and reconciliation sweep) so failed, timed-out, or `startup_failure` runs outside pull requests are noticed promptly.
  - Reuse `release.ts`'s `scheduled()` latest-per-workflow query (which already tracks `conclusion IN ('success', 'failure', 'timed_out', 'startup_failure')`) and its `stillScheduled()` check strictly for `event = 'schedule'` incidents so deleted, disabled, or unscheduled cron workflows auto-resolve instead of staying open forever. For non-scheduled (`push` / `workflow_dispatch`) workflows, never apply `stillScheduled()` (which checks `on.schedule` and would prematurely clear a failed `deploy.yml`); only auto-resolve on workflow retirement when GitHub reports the workflow itself is `deleted`, `disabled_*`, or `404`.
  - Filter to non-PR runs that matter operationally: `event = 'schedule'` and release/deploy/nightly runs triggered by default-branch, release-branch, or tag `push` / `workflow_dispatch`.
  - Skip runs that Kixel Quest itself dispatched for [coalesced nightlies](/quest/m1/ci/nightly-release.md) or [deploy sandboxes](/quest/m1/ci/deploy.md) (which emit their own reserved `namespace = 'nightly'` / `namespace = 'deploy'` alerts directly into the same hub), so one failure never produces duplicate incidents.
- **Killed-runner exclusion & failing-job excerpts:**
  - Exclude `cancelled` runs immediately.
  - Because `runs.jobs` stores only `{name, runner, labels, started, completed, conclusion}` without exit codes or log output, fetch check-run annotations and/or bounded tails of failing job logs ONLY when a qualifying workflow run fails or times out (never on passing runs, avoiding unnecessary API fan-out), and apply [open breaks](/quest/m0/open-breaks.md)'s shared killed-runner classifier (exit 143/129 or all failing jobs cancelled/killed) to suppress preempted-runner noise and attach a bounded failure excerpt to genuine alerts.
- **Fingerprint, severity, and ref/target-scoped auto-resolution:**
  - Key incidents in `Repository` DO under reserved `namespace = 'ci'`, `source = String(workflow_id)`, and an unambiguous structured fingerprint covering `(event, target)`:
    - For `schedule` and `push` runs: `target` is the run's `head_branch` (or tag ref for tag pushes), so consecutive failures collapse into one incident while a `push` run never collides with a `schedule` run and a `main` run never collides with `release` or a `v*` tag.
    - For `workflow_dispatch` runs (such as `.github/workflows/install-check.yml`, which takes a `tag` input from `main`): expose the tag in a structured `run-name:` in `.github/workflows/install-check.yml`, persist each run's `display_title` / parsed target tag during run ingestion, and key by that target so a fresh passing dispatch for the same tag resolves a failed incident while a passing dispatch for `v2` never clears `v1`. When a dispatched workflow's target is not exposed in its run name or metadata, fall back to keying by `run_id` and accept a passing rerun (`run_attempt > 1`) of that exact run as recovery evidence.
  - Default severity: `warning` for scheduled/nightly test suites and `critical` for release/deploy workflow failures on protected branches or tags.
  - Auto-resolve an open `ci` incident ONLY when:
    1. A later completed run or successful rerun (`run_attempt > 1`) with the exact same `(workflow_id, event, target)` finishes with `conclusion = 'success'`, OR
    2. For `schedule` incidents, `stillScheduled()` confirms the workflow is deleted, disabled, or no longer scheduled; for non-scheduled incidents, GitHub reports the workflow is `deleted`, `disabled_*`, or `404`.
  - Nightly batch entry workflows ([nightly batch](/quest/m0/ci/nightly-batch.md), amended 2026-12-01): key each incident by the suite, the called workflow whose jobs failed, instead of the entry workflow, and treat a `schedule` run and a `workflow_dispatch` carrying the batch's run-title marker as the same event. Resolve a suite's incident only when a later run actually ran that suite's jobs and they passed; a run that skipped the suite, however it concluded, resolves nothing. Put the suite's own commit range from the batch's job summary in the incident. Retirement checks (`stillScheduled()`) read the entry workflow's id, which holds the schedule, never the suite's, whose reusable workflow has only `workflow_call`. A failure before any suite runs, such as the entry run's `startup_failure` or its batch step failing to read run history, opens an incident keyed by the entry workflow, which a later run whose batch step completes resolves.
  - Append both open/hit and auto-resolve transitions to the R2 alerts log so `just rebuild` reproduces them.

Tests: against a fake GitHub and local Worker, a failed, timed-out, or `startup_failure` `schedule` `workflow_run` opens one `warning` alert under `namespace = 'ci'` naming the workflow, failing jobs, bounded excerpt, commit SHA, and run URL; a second consecutive nightly failure increments the same incident's `hit_count`; a passing `push` run of the same workflow does NOT auto-resolve a `schedule` incident; a successful rerun or later passing run with the same `(workflow_id, event, target)` (including a tag-scoped release workflow rerun) auto-resolves it; a failed `workflow_dispatch` install check for `v1` on `main` (whose structured `run-name` exposes `v1` and is persisted during ingestion) is NOT cleared by a passing dispatch for `v2` on `main`, and IS resolved by a fresh passing dispatch (or rerun) for `v1`; an untagged `workflow_dispatch` fallback keys by `run_id` and resolves only on a passing rerun of that run; deleting or unscheduling a failing `schedule` workflow auto-resolves its incident via `stillScheduled()`, whereas a failed non-scheduled `push`/`workflow_dispatch` workflow (like a deploy workflow) is NOT auto-resolved by `stillScheduled()` unless the workflow itself is deleted/disabled; a `cancelled` run or a run whose failing jobs exited 143/129 (from fetched failure evidence) opens no alert; a failed PR run or Kixel Quest-dispatched nightly/deploy run opens no duplicate `ci` alert; and `just rebuild` preserves open and auto-resolved CI incidents.

## Required

- [Count a break on main while main is still red](/quest/m0/open-breaks.md) - shared killed-runner job classification

## Related

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - future `quest.toml` nightly runner emitting `nightly:` alerts into the same store
- [Isolated release and deploy sandboxes](/quest/m1/ci/deploy.md) - future deploy runner emitting `deploy:` alerts into the same store
