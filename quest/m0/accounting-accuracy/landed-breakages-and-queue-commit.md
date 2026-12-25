# [M] Record queue landing commits and sync breakages from v_landed

## Goal

Persist `queue_landings.commit` and retry undelivered landing events in `quest-land`, replace merge-only webhook breakage extraction with a unified `v_landed` breakage syncer so queue-closed fork and unmovable-branch fixes are never dropped, and stop dropping pre-landing or slightly clock-skewed escapes from 7d/28d escape windows.

Non-goals: changing how `quest-land` decides whether to move a head branch vs close a landed PR, changing the one-culprit-per-incident fold in `v_breakages` (`breakageKey` / `docs/telemetry.md`), or changing the `## Caused by` markdown format.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after Dark Matter accounting audit): ✅ replace merge-only `## Caused by` extraction with a unified single-flight `v_landed` breakage syncer (`syncBreakages`, modeled on `packages/server/src/culprits.ts`) triggered on `pull_request`/`closed` webhooks, trusted `POST /ingest/queue` `"landed"` events, and an hourly sweep (rejected: event-only extraction in `webhook.ts` and `endpoints/queue.ts`, which misses historical queue-closed PRs and webhook/queue arrival races).

- **Send `commit` and persist undelivered landing events in `quest-land` (`packages/land/src/land-queue.ts`, `packages/land/src/land-events.ts`)**:
  - Pass `commit: member.commit` from `settle()` through `show()` into `queueReporter.report()` and `QueueEvent` (already accepted by `packages/server/src/endpoints/queue.ts` and `queue_landings.commit`, so rollout is `server-skew` safe).
  - Persist undelivered `"landed"` events in `land-queue`'s state file and retry on subsequent passes until `POST /ingest/queue` returns HTTP 200, so transient outages or 401 backoff never permanently flip a queue-closed landing into wasted spend in `v_wasted_spend` or leave its quest stuck in `v_claims`.
- **Add unified `v_landed` breakage syncer (`packages/server/src/breakages.ts`, `packages/server/src/shared/webhook.ts`, `packages/server/src/endpoints/queue.ts`, `packages/server/src/main.ts`)**:
  - Implement a single-flight `syncBreakages(db)` loop (mirroring `packages/server/src/culprits.ts`) that queries `v_landed` PRs whose landing-time `body` matches `## Caused by` and that do not yet have `sender = 0` rows in `breakage_reports`, inserts them using `@kixel-ai/quest-core`'s `causedBy()` (`named_at = landed_at`, `at = opened_at`), and then triggers `culprits.schedule()`.
  - Trigger `syncBreakages.schedule()` after `pull_request` (`closed`) webhooks and after trusted `POST /ingest/queue` requests that insert `queue_landings`, plus an hourly background sweep for missed/historical queue-closed PRs. Do not re-ingest post-merge `edited` webhooks (so a non-writer contributor cannot rewrite top-ranked `sender = 0` breakage reports after landing; post-landing corrections stay on `quest records incident --pr` and the override command as `docs/telemetry.md` specifies).
- **Fix escape-window lower bounds (`packages/server/migrations/views/{breakages,models,reviews}.sql`)**:
  - In `ui_bugs` (`breakages.sql`), `ui_rules_deltas`, `v_merge_outcomes`, `v_model_cells`, `ui_writer_pulls` (`models.sql`), and `v_review_scores` (`reviews.sql`), compare escape windows using `b.at <= l.landed_at + INTERVAL 7 DAY` (or `28 DAY`) and verify the breakage/fix landed at or after the culprit rather than silently dropping escapes whenever `fix.opened_at < culprit.landed_at` or `queue_landings.at` is slightly ahead of GitHub's `opened_at`.
- **Verification**: add unit and ClickHouse tests covering queue-closed fork PRs with `## Caused by`, webhook-before-queue and queue-before-webhook arrival order, `commit` matching in `v_landed`/`v_claims`, retry persistence on failed queue POSTs, ignoring post-merge body edits from non-writers, and pre-landing fix PRs inside the 7-day window; run `just check` and `just test`.

## Related

- [Preserve Claude resume metadata in v_sessions and fix ClickHouse cost and review views](/quest/m0/accounting-accuracy/session-resume-and-view-dedup.md) - also edits `packages/server/migrations/views/{breakages,models,reviews}.sql`
- [Enforce writer A/B ITT attribution and fix routing dashboard bias](/quest/m0/accounting-accuracy/experiment-itt-and-dashboard-bias.md) - consumes mature escape rates from `ui_writer_pulls` and `v_merge_outcomes`
