# [S] Stop quest-land routine alerts, add candidate_sha on restore_refused, and add filed_issue telemetry action

## Goal

Stop `quest land --alert-url` from emitting routine queue-drop, `red_suite`, and `landing_check` alerts while keeping `restore_refused` alerts (carrying `candidate_sha: to`), add `"filed_issue"` to `ALERT_ACTIONS` and the alert health views for `POST /ingest/alerts`, and update `docs/merge-queue.md` and `docs/telemetry.md`.

Non-goals: changing `t3-alerts` itself (tracked in `kixel-ai/dotfiles#1748` under `/quest/m0/alert-diet/`), adding a new ClickHouse column or schema migration for issue references, or changing `quest-land`'s PR drop comments or `quest/red/` filing behavior.

## Plan

Decided 2026-12-26 (maintainer, /quest-import): ✅ cleanly delete routine queue-drop, `red_suite`, and `landing_check` alert emission (`Alerts.drop()`, `ALERT_REASONS`, `QUEUE_GRACE`, `QueueAlertCheck`, `queueAlertDue()`/`stillDue`, and `advanceFilings()` alert callbacks), keeping only `restore_refused` via `Alerts.raise()` and `alerts.json` delivery retries (rejected: opt-in `--alert-routine` flag).

Decided 2026-12-26 (maintainer, /quest-import): ✅ fold `quest/m0/land-alert-run-id-and-candidate-sha.md` ([#2678](https://github.com/kixel-ai/quest/issues/2678)) into this quest: carry `candidate_sha: to` (`head.to`, the PR's current unlanded head matching GitHub's `headRefOid`, omitting `run_id`) on `restore_refused` alerts so `t3-alerts` can verify the failed check on the stuck head and deduplicate replayed alerts across a 14-day window.

Decided 2026-12-26 (maintainer, /quest-import): ✅ add `"filed_issue"` to `ALERT_ACTIONS` in `packages/core/src/alerts.ts` with no new DB column or ClickHouse migration (carry the issue URL/number in `reason`; rejected: optional `issue` wire field + migration), and update `packages/server/migrations/views/health.sql` (`v_alert_funnel` / `ui_alert_health`) so `filed_issue` counts as terminal automated handling (`resolved_at` / `autonomous`) rather than unresolved. Deploy note: `kixel.quest` must deploy the `"filed_issue"` enum before `kixel-ai/dotfiles#1748` starts emitting it.

Implementation:

- **Outage-only `quest-land` alerts (`packages/land/src/land-alerts.ts`, `packages/land/src/land-recovery.ts`, `packages/land/src/land-watch.ts`, `packages/land/src/land-queue.ts`)**:
  - In `packages/land/src/land-alerts.ts`:
    - Remove `ALERT_REASONS`, `QUEUE_GRACE`, `QueueAlertCheck`, `Alerts.drop()`, and the `stillDue` dependency and pending-check cancellation branch in `Alerts.deliver()`, keeping `Alerts.raise()`, `flush()`, `settled()`, `alertBody()`, `alertTarget()`, and `alerts.json` persistence/retries intact.
    - Narrow `Alert.source` to `"queue"` (since `red_suite` and `landing_check` are no longer emitted by `quest-land`) and add optional `candidate_sha?: string` (serialized only when defined).
  - In `packages/land/src/land-recovery.ts`:
    - Remove the `context.alerts.drop(...)` call in `handBack()` and the `alert` callback/dispatch in `advanceFilings()` (for both `red_suite` and `landing_check`). Remove unused `alerts` threading from `Recovery` if no longer referenced there.
  - In `packages/land/src/land-watch.ts`:
    - Remove `queueAlertDue()` and the `stillDue` wiring when constructing `Alerts`.
  - In `packages/land/src/land-queue.ts` (`quarantine()`):
    - Keep `this.queue.alerts?.raise([this.name, number, to, "restore_refused"], ...)` and include `candidate_sha: to` (the PR's current stuck head matching GitHub's `headRefOid` and the alert identity; never a constant or placeholder, and omit `run_id`).
- **Telemetry enum & views (`packages/core/src/alerts.ts`, `packages/server/migrations/views/health.sql`)**:
  - Add `"filed_issue"` to `ALERT_ACTIONS` in `packages/core/src/alerts.ts` and update the doc comment on `ALERT_ACTIONS` (no new wire field, no new ClickHouse migration).
  - Update `v_alert_funnel` in `packages/server/migrations/views/health.sql` so `resolved_at` includes `action IN ('resolved_ops', 'pr_merged', 'filed_issue')`, ensuring `filed_issue` counts as terminal automated handling (`resolved` and `autonomous`) in `ui_alert_health` and clears prior escalations on the same key.
- **Docs (`docs/merge-queue.md`, `docs/telemetry.md`)**:
  - Update the `--alert-url` section and JSON payload example in `docs/merge-queue.md` to document that `quest-land` only emits `restore_refused` outage alerts with `candidate_sha` (and no longer alerts on routine drops, `red_suite`, or `landing_check`).
  - Document `"filed_issue"` alongside `resolved_ops` / `pr_merged` in `docs/telemetry.md`.
- **Tests (`packages/land/test/`, `packages/core/test/`, `packages/server/test/alerts.test.ts`)**:
  - Update `packages/land/test/land-alerts.test.ts`, `packages/land/test/land-daemon.test.ts`, `packages/land/test/land-queue-restore.test.ts`, `packages/land/test/land-queue-waiting.test.ts`, `packages/land/test/land-watch.test.ts`, and `packages/land/test/land-watch-shared.ts` to remove routine-drop / `QUEUE_GRACE` / `queueAlertDue` tests and verify `restore_refused` includes `candidate_sha: to` (omitting `run_id`) and persists across `alerts.json` reloads while routine drops and `red_suite`/`landing_check` filings emit no alerts.
  - Add unit/view tests covering `"filed_issue"` validation in `parseAlertEvents` and terminal resolution / `autonomous` counting in `v_alert_funnel` and `ui_alert_health`.
  - Run `just check` and `just test`.

## Closes

- [#2744](https://github.com/kixel-ai/quest/issues/2744)
- [#2678](https://github.com/kixel-ai/quest/issues/2678)
