# [S] Distinguish actively bisecting merge queues from stalled queued PRs in /api/health

## Goal

Update `queue()` in `packages/server/src/health.ts` so `queued` PRs waiting behind a fresh active `testing` candidate on the same `(repository_id, base)` do not trip `/api/health` on `enqueued_at` age alone, while still alerting on stale daemon snapshots, `testing` candidates exceeding `stallMinutes`, `queued` PRs with no fresh active `testing` candidate, missing `queue_events`, and livelocked queues that fail to produce a `landed` or `dropped` outcome within a bounded livelock window. Keep `QueueCheck`'s response shape backward-compatible with `kixel-quest-health.service`, with no ClickHouse schema or wire-protocol change.

Non-goals: raising `QUEST_QUEUE_STALL_MINUTES` globally, special-casing individual repositories in `kixel-quest-health.service`, adding new `queue_snapshots`/`queue_events` columns or ingest wire fields, or catching daemon crash-loops that reset in-memory `enqueuedAt` in `packages/land/src/land-events.ts:206-222` (covered by service/host monitoring rather than querying `queue_events` on every fresh queue).

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3009](https://github.com/kixel-ai/quest/issues/3009) from `kixel-ai/dotfiles#2104`): ✅ fix `queue()` in `packages/server/src/health.ts` using existing `queue_snapshots` and `queue_events` tables with a bounded livelock window rather than raising global `QUEST_QUEUE_STALL_MINUTES` to 360–480m in dotfiles (degrades real deadlock detection across fast repositories and still fails on longer bisections), special-casing `rattle` in `kixel_quest_health.py` (duplicates server health semantics client-side and hides real `rattle` deadlocks), or adding new ClickHouse columns/wire fields when `queue_events` already captures queue transitions.

- **Root cause & existing schema (no `server-skew` / migration needed)**:
  - `packages/server/src/health.ts:546-598` (specifically `:577-587`) computes `const since = Number(testing ?? enqueued)` per candidate and flags every trailing `queued` PR past `stallMinutes` even while the queue watcher is actively bisecting earlier candidates (e.g. `rattle`'s 7-PR batch running 4 healthy 68–85m bisect builds under `QUEST_QUEUE_STALL_MINUTES=180`, evicting `#129` and testing `#21`).
  - `queue_snapshots` (`packages/server/migrations/0001_schema.sql:60`, read via `ui_queue_backlog` in `packages/server/migrations/views/queue.sql:1-9`) already exposes `repository_id`, `repository`, `base`, daemon heartbeat `at`, and per-entry `(number, enqueued_at, testing_since)`.
  - `queue_events` (`packages/server/migrations/0001_schema.sql:56`, ingested by `packages/server/src/endpoints/queue.ts:22-37` from `packages/land/src/land-events.ts:132-242` and `packages/land/src/land-queue.ts:500-551,1374,1971`) already records `(repository_id, repository, base, number, candidate, state, at, duration_ms, reason)`, and `queue_landings` (`0001_schema.sql:58`) records trusted landings.
- **Account for `land-queue.ts` bisection and livelock transitions**:
  - In `packages/land/src/land-queue.ts:500-551` (`show(number, head, view, candidate = head)`) and `packages/land/src/land-events.ts:154-174` (`report()`), `candidate` is the PR's tested head SHA (`entry.head`) and `report()` suppresses duplicate consecutive `(number, candidate, state)` calls. During a bisect (`candidateFailure` and `nextPicks` in `packages/land/src/land-queue-kernel.ts:13-35`, default `--batch-size 8` in `packages/land/src/options.ts:88-92`), a failed batch gets at most `1` intact infrastructure retry before bisecting in halves, so the first `landed` or `dropped` event arrives after up to `1 + ceil(log2(8)) + 1 = 5` runs (`4 × 85m = 340m`, or `5 × 85m = 425m` with an infra retry, on `rattle`).
  - A livelocked watcher looping through `retrying`, `repushing`, `giveUp`, or base-move `rebuilding` resets `testing_since` in `queue_snapshots` on each pass without producing any `landed` or `dropped` outcome—even on a busy base where new PRs or head pushes keep arriving and entering `testing` (`nextPicks` has no suspects after `giveUp`/`rebuilding`, so new arrivals join the next batch). Counting `testing` arrivals as progress would let a busy-base livelock stay `200` indefinitely, so only `landed`/`dropped` outcomes reset the livelock clock.
  - Note: on a daemon process restart, `land-events.ts:206-222` loses its in-memory `eligible` map and resets `enqueuedAt` to `started ?? now`; daemon crash-loops are outside this check's scope.
- **Health check rules in `packages/server/src/health.ts`**:
  - Select `repository_id, repository, base, toUnixTimestamp64Milli(at) AS at, ...` from `ui_queue_backlog`.
  - Preserve existing checks:
    1. **Stale daemon snapshot**: `Number(at) < cutoff` → record in `stale` and skip candidate checks for that queue.
    2. **Frozen tester**: any entry with `testing !== null && Number(testing) < cutoff` → record in `stalled` with `state: "testing"`.
    3. **Unserved queue**: when no entry on `(repository_id, base)` has `testing !== null && Number(testing) >= cutoff`, any `queued` entry with `Number(enqueued) < cutoff` → record in `stalled` with `state: "queued"`.
  - **Bounded livelock check**: for any `(repository_id, base)` that has a fresh active tester (`testing !== null && Number(testing) >= cutoff`) AND at least one entry with `Number(enqueued) < cutoff` (covering both trailing `queued` PRs and a single-PR restart livelock):
    - Query `queue_events FINAL` only when such queues exist, resolving `repository_id` via the same alias lookup as `ui_queue` (`packages/server/migrations/views/queue.sql:18-24`: `if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2))`, never joining by `repository` name alone so renamed repositories stay accurate).
    - Over a 7-day lookback (matching `ui_queue_backlog`'s 7-day retention), read per `(repository_id, base)`:
      - `latest_event_at`: `max(at)` across all `queue_events` rows (to verify event ingestion is live for the current queue: fail closed if `latest_event_at` is null or `< oldestEnqueued`, meaning no `queue_events` arrived since the current entries were enqueued).
      - `last_outcome_at`: `maxIf(at, state IN ('landed', 'dropped'))`.
    - Anchor the livelock clock at `progressAnchor = Math.max(oldestEnqueued, lastOutcomeAt ?? 0)` where `oldestEnqueued = Math.min(...candidates.map(([, enqueued]) => Number(enqueued)))`. Anchoring at `oldestEnqueued` gives a fresh batch (including PRs re-armed after an older drop) a full first bisect budget after an idle period without ever letting new `testing` arrivals extend a livelocked queue.
    - Set the livelock bound to `livelockMinutes = stallMinutes * QUEUE_LIVELOCK_MULTIPLIER` with `QUEUE_LIVELOCK_MULTIPLIER = 5` (`300m` at default `QUEUE_STALL_MINUTES = 60`, `900m` when `stallMinutes = 180`), grounded in the worst-case run count before the first outcome for default `--batch-size 8`: `1` intact infrastructure retry (`packages/land/src/land-queue-kernel.ts:13-22`) + `ceil(log2(8)) + 1 = 4` bisect runs = `5` runs, each bounded by `stallMinutes` (covering both `rattle`'s measured `4 × 85m = 340m` / `5 × 85m = 425m` bisections and default `60m` deployments with 50m builds). Document this grounding inline next to the constant.
    - Fail closed when `latest_event_at` is null or `< oldestEnqueued` (missing `queue_events`), OR when `now - progressAnchor > livelockMinutes * 60_000`: flag aged entries (`Number(enqueued) < cutoff`) on that `(repository_id, base)` in `stalled` using the existing `QueueCheck` entry shape (`state: testing === null ? "queued" : "testing"`, `ageMinutes` from `enqueued`). When `queue_events` are present and `now - progressAnchor <= livelockMinutes * 60_000`, trailing `queued` PRs behind a fresh active tester do not trip `stalled`.
  - Keep `QueueCheck`'s JSON response shape (`{ ok, status, stallMinutes, queues, empty, stale, stalled }`) backward-compatible with `kixel-quest-health.service`.
- **Verification**:
  - Add deterministic ClickHouse tests in `packages/server/test/health.test.ts` (near `:583-608`) covering:
    1. Healthy long bisection (aged `queued` PRs behind a fresh `testing` candidate with live `queue_events` within `livelockMinutes` of `oldestEnqueued` or a recent `landed`/`dropped`) → `200`.
    2. Healthy bisect of PRs re-armed after an older drop (`last_outcome_at` older than `livelockMinutes`, `oldestEnqueued` within `livelockMinutes`, fresh `testing` event `>= oldestEnqueued`) → `200`.
    3. No active tester (aged `queued` PRs, no fresh `testing` entry) → `503`.
    4. Frozen tester (`testing_since` older than `stallMinutes`) → `503`.
    5. Livelock past `livelockMinutes`: both repeated restarts of identical `(number, candidate)` (multi-PR and single-PR) AND a busy-base livelock where new PRs keep entering `testing` without any `landed`/`dropped` outcome → `503`.
    6. Stale daemon snapshot (`at < cutoff`) → `503`.
    7. Missing `queue_events` (fresh `testing_since` and aged `queued` PR, no `queue_events` since `oldestEnqueued`) fails closed → `503`.
    8. Renamed repository matched by resolved `repository_id` → `200` when progressing.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3009](https://github.com/kixel-ai/quest/issues/3009) - distinguish actively bisecting merge queues from stalled queued PRs in /api/health
