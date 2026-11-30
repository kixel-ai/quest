# [M] Detect failed scheduled, nightly, and release workflow runs across all installed repos

## Goal

Whenever a scheduled (`schedule`), nightly, or release/deploy GitHub Actions workflow run fails, times out, or hits `startup_failure` on an installed repository, Kixel Quest automatically opens or updates an alert incident in that repository's `alerts` store (reusing `packages/web/src/release.ts`'s `scheduled()` and `stillScheduled()` logic and [open breaks](/quest/m0/open-breaks.md)'s killed-runner classifier), and auto-resolves it when a subsequent run or rerun of that same `(workflow_id, event, head_branch)` succeeds or the workflow is deleted/disabled/unscheduled. Every installed repository's nightlies and release workflows are monitored automatically without per-repo `alert.yml` workflows or manual cron jobs.

Non-goals: alerting on pull-request runs (those belong to the PR and merge queue), alerting on `cancelled` runs or jobs killed by runner preemption, duplicating incidents for runs Kixel Quest itself dispatched under [coalesced nightlies](/quest/m1/ci/nightly-release.md) or [deploy sandboxes](/quest/m1/ci/deploy.md), or dispatching triage agents in `m0` (covered by [alert triage](/quest/m1/alert-triage.md)).

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ Detect failed scheduled, nightly, and release runs directly inside `kixel.quest` from its GitHub webhook and run index across every installed repository (rejected: requiring per-repo workflows to `POST /alerts`; waiting for [coalesced nightlies](/quest/m1/ci/nightly-release.md)).

Implementation notes:

- **Webhook & run-index hook (`packages/web/src/webhook.ts`, `packages/web/src/repository.ts`, `packages/web/src/release.ts`):**
  - Subscribe to and handle `workflow_run` (alongside the existing completed-run ingestion and reconciliation sweep) so failed, timed-out, or `startup_failure` runs outside pull requests are noticed promptly.
  - Reuse `release.ts`'s `scheduled()` latest-per-workflow query (which already tracks `conclusion IN ('success', 'failure', 'timed_out', 'startup_failure')`) and its `stillScheduled()` check so deleted, disabled, or unscheduled workflows auto-resolve their open incidents instead of staying open forever.
  - Filter to non-PR runs that matter operationally: `event = 'schedule'` and release/deploy/nightly runs triggered by default-branch, release-branch, or tag `push` / `workflow_dispatch`.
  - Skip runs that Kixel Quest itself dispatched for [coalesced nightlies](/quest/m1/ci/nightly-release.md) or [deploy sandboxes](/quest/m1/ci/deploy.md) (which emit their own reserved `nightly:<ref>` / `deploy:<env>` alerts directly into the same hub), so one failure never produces duplicate incidents.
- **Killed-runner exclusion & failing-job excerpts:**
  - Exclude `cancelled` runs immediately.
  - Because `runs.jobs` stores only `{name, runner, labels, started, completed, conclusion}` without exit codes or log output, fetch check-run annotations and/or bounded tails of failing job logs ONLY when a qualifying workflow run fails or times out (never on passing runs, avoiding unnecessary API fan-out), and apply [open breaks](/quest/m0/open-breaks.md)'s shared killed-runner classifier (exit 143/129 or all failing jobs cancelled/killed) to suppress preempted-runner noise and attach a bounded failure excerpt to genuine alerts.
- **Fingerprint, severity, and ref-scoped auto-resolution:**
  - Fingerprint deterministically using the reserved built-in namespace `ci:<workflow_id>:<event>:<head_branch>` (using the tag ref for tag-triggered release workflows) so consecutive failures of the same workflow/event/ref collapse into one open incident, while a `push` run never collides with a `schedule` run and a `main` run never collides with a `release` or `v*` tag run.
  - Default severity: `warning` for scheduled/nightly test suites and `critical` for release/deploy workflow failures on protected branches or tags.
  - Auto-resolve an open `ci:<workflow_id>:<event>:<head_branch>` incident ONLY when a later completed run or successful rerun (`run_attempt > 1`) with the exact same `(workflow_id, event, head_branch)` finishes with `conclusion = 'success'`, OR when `stillScheduled()` confirms the workflow is deleted, disabled, or no longer scheduled. Append both open/hit and auto-resolve transitions to the R2 alerts log so `just rebuild` reproduces them.

Tests: against a fake GitHub and local Worker, a failed, timed-out, or `startup_failure` `schedule` `workflow_run` opens one `warning` alert (`ci:<workflow_id>:schedule:<default_branch>`) naming the workflow, failing jobs, bounded excerpt, commit SHA, and run URL; a second consecutive nightly failure increments the same incident's `hit_count`; a passing `push` run of the same workflow does NOT auto-resolve a `schedule` incident; a successful rerun or later passing run with the same `(workflow_id, event, head_branch)` (including a tag-scoped release workflow rerun) auto-resolves it; deleting or disabling a failing scheduled workflow auto-resolves its incident via `stillScheduled()`; a `cancelled` run or a run whose failing jobs exited 143/129 (from fetched failure evidence) opens no alert; a failed PR run or Kixel Quest-dispatched nightly/deploy run opens no duplicate `ci:` alert; and `just rebuild` preserves open and auto-resolved CI incidents.

## Required

- [Structured alert ingestion, scoped keys, and deduplication](/quest/m0/alerts/ingest.md) - Repository DO `alerts` store, reserved fingerprint namespaces, and R2 lifecycle log
- [Count a break on main while main is still red](/quest/m0/open-breaks.md) - shared killed-runner job classification

## Related

- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - future `quest.toml` nightly runner emitting `nightly:` alerts into the same store
- [Isolated release and deploy sandboxes](/quest/m1/ci/deploy.md) - future deploy runner emitting `deploy:` alerts into the same store
