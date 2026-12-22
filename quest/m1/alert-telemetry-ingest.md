# [S] Add /ingest/alerts telemetry and remediation funnel visibility on kixel.quest

## Goal

Add `POST /ingest/alerts` to `kixel-quest-server`, a ClickHouse `alerts` table and summary views, and an Alerts panel on `kixel.quest`'s `#system` tab so automated alert remediation (host alerts, CI failures, queue drops, and red/landing quests) has end-to-end visibility into volume, deduplication, auto-fix/PR-merge success rate, escalations, and MTTR.

Non-goals: implementing the alert receiver daemon itself (owned by host configuration) or dispatching alerts from the visibility server.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ add `POST /ingest/alerts` telemetry and remediation funnel visibility on `kixel.quest` as part of the unified trigger contract (rejected: keeping alert receiver state local-only).

Implementation:
1. **Wire schema (`packages/core/src/`):**
   - Define `AlertEvent` and `parseAlertEvents` in `@kixel-ai/quest-core`: `id` (alert key + cycle ID), `at`, `source` (`host`, `ci`, `queue`, `red_suite`, `landing_check`), `repository`, `host` (optional), `key`, `title`, `action` (`received`, `deduped`, `started`, `followed_up`, `retried`, `resolved_ops`, `pr_opened`, `pr_merged`, `escalated`, `fallback_discord`), `threadId` (optional), `pr` (optional number), `model` (optional), `durationMs` (optional), `reason` (optional).
2. **Ingest & ClickHouse migrations (`packages/server/src/ingest.ts`, `packages/server/migrations/`):**
   - Add `POST /ingest/alerts` authenticated with the existing ingest bearer token.
   - Create `alerts` table and `v_alert_funnel` / `ui_alert_health` views measuring 1d/7d/30d alert counts by source and repository, dedupe rate, autonomous resolution rate (`resolved_ops` + `pr_merged`), escalation rate, and median/p95 MTTR.
   - Surface active unresolved escalations in `/api/health` (informational) and `#system` on `kixel.quest`.
3. **Verification:** Add wire validation, ingest, ClickHouse view, and dashboard tests in `packages/server/test/` and `test/`. Run `just check` and `just test`.

## Related

- [Add quest-land preflight checks, failure attribution, and drop/red-quest alert webhooks](/quest/m0/land-preflight-and-webhooks.md) - produces queue-drop and red-quest alerts
- [Ship a reusable CI alert workflow targeting webhook receivers](/quest/m0/ci/reusable-ci-alert.md) - produces CI failure alerts
