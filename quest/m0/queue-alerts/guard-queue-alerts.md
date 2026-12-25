# [S] Gate queue alerts on a grace window and live PR state

## Goal

Stop `quest-land` from raising stale or racing `queue` alerts by holding new `queue` drop alerts for a short grace window and re-checking live PR state (`OPEN`, same `head`, unqueued/unarmed, unheld) before every send and retry, cancelling any pending alert whose PR is already merged, closed, updated, re-queued, or held by another session.

Non-goals: delaying `red_suite` or `landing_check` alerts (which have no PR owner waiting to claim them), dropping `merge_conflict` from `ALERT_REASONS`, or adding receiver-side dedup/coalescing outside `quest-land`.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after auditing 83 `[alert]` transcripts from Dec 18-25 where `Alerts.deliver()` retried stale alerts up to an hour after `429` storm caps and `handBack()` raced active author threads and `/quest-yolo` workers):
- ✅ Grace window + live pre-send/retry guard on `queue` alerts (rejected: dropping `merge_conflict` from `ALERT_REASONS`, live guard without a grace window, dropping `queue` alerts from `quest-land` entirely).

Implementation:

- **Grace window (`packages/land/src/land-alerts.ts`)**:
  - Add a 5-minute grace constant (`QUEUE_GRACE = 5 * 60_000`, grounded in Dec 25 race logs where active author threads, auto-retries, and `/quest-yolo` workers took holds or re-queued within 0.5-4 minutes, e.g. `kixel-ai/quest#2508` auto-retried in 4 min and `moq-dev/moq#13852` re-queued in 3 min).
  - Have `Alerts.drop()` schedule `pending.next = now + QUEUE_GRACE` (never calling `flush()` for an immediate send), while `Alerts.raise()` for `red_suite` and `landing_check` keeps `next = now` and flushes immediately.
- **Live pre-send and pre-retry guard (`packages/land/src/land-alerts.ts`, `packages/land/src/land-watch.ts`, `packages/land/src/land-queue.ts`, `packages/land/src/land-recovery.ts`)**:
  - Persist `{ repository, number, head, since }` (plus optional GraphQL node `id` and `repairHead` when known) on `pending` in `alerts.json` so a daemon restart keeps the guard intact.
  - When `handBack()` raises an alert after `recover()` already pushed a repair commit (e.g., `requeue()` threw `SignalRefusal` or GitHub refused to re-enqueue), pass `removal.repair?.head` alongside `removal.head` (or accept either head as `recover()` does at `packages/land/src/land-recovery.ts:436`) so the watcher's own repair commit never cancels its own handback alert.
  - Inject an async `stillDue?: (check: QueueAlertCheck) => Promise<boolean>` dependency into `Alerts` (wired in `land-watch.ts` using `GitHub` + `readPull` / repository-and-number query so `land-alerts.ts` stays testable without live network).
  - A `queue` alert is still due iff the PR is `OPEN`, `headRefOid` matches the expected head (`head` or `repairHead`), it has not been re-queued or re-armed since `since` (reusing `queued(pull, since)` from `packages/land/src/land-recovery.ts:163`, which checks `mergeQueueEntry != null` or `autoMergeRequest.enabledAt > since` so a stale pre-drop `autoMergeRequest` never falsely counts as re-armed), and it is not held (`!isHeld(pull)`).
  - Before **every** HTTP `POST` in `Alerts.deliver()` (both the first send after `QUEUE_GRACE` and every backoff retry after `429`/`503`), evaluate `stillDue`.
  - If `stillDue` returns `false`, delete the **entire** record (`delete this.records[id]`) when the alert was never sent, save `alerts.json`, and log the cancellation instead of posting — so if the PR is re-queued during grace and later fails a second time at the same head, `raise()` can still alert on the new drop.
  - If `stillDue` throws transiently (GitHub 5xx / rate limit / network), fail closed on that attempt: do not post the alert, and schedule the normal backoff retry (counting toward `ATTEMPTS`).
- **Docs & tests (`docs/merge-queue.md`, `packages/land/test/`)**:
  - Document the 5-minute grace window and live PR state guard for `queue` alerts in `docs/merge-queue.md`.
  - Add unit tests in `packages/land/test/` covering: `queue` drop waits `QUEUE_GRACE` while `red_suite`/`landing_check` sends immediately; cancellation before first send when the PR becomes merged, closed, pushed, re-queued/re-armed after `since`, or held during grace; stale pre-drop `autoMergeRequest` does **not** cancel the alert; post-repair handback (`removal.repair.head`) does **not** cancel its own alert; a cancelled unsent alert allows a subsequent drop at the same head to raise again; cancellation on retry after `429` once the PR resolves; and fail-closed backoff without sending when `stillDue` throws.
