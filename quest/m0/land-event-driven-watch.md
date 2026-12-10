# [M] React to merge queue check completion and drop post-land idle skip

## Goal

Eliminate the 60-second fixed polling sleep (`daemonLoop` in `packages/cli/src/land-daemon.ts`) and the post-land `own.landing` skip (`packages/cli/src/land-queue.ts:763`) in `quest land watch` so a green queue build lands within seconds of finishing and the next pick starts in the same pass instead of wasting 28 to 62 seconds of dead idle time after every landed PR.

Non-goals: changing merge-queue concurrency (owned by [Run speculative parallel builds in quest land](/quest/m0/land-speculative-queue.md)) or making queue progress strictly depend on `kixel.quest` availability (standalone daemons must continue working via fallback polling).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul):

- ✅ **Velocity is #1 priority:** place event-driven merge-queue wakeups and removal of the post-land idle skip in `m0`.
- ✅ **Event-driven wakeup with safe fallback:** wake `quest land watch` promptly on check/workflow/PR/queue webhook events through `kixel.quest` (with an adaptive fast fallback poll while a build is active and a slow safety-net poll when idle), and start the next queued pick immediately after landing without burning an extra idle pass.

Implementation design:

1. **Drop the post-land `own.landing` skip (`packages/cli/src/land-queue.ts`):**
   - Today `ownPass` sets `own.landing = true` inside `own.land()` and skips starting the next pick at line 763 (`if (!build && !own.landing)`), forcing a full second `ownPass` round-trip (re-querying rules, `resolvePreparedQueue`, and every queued PR) before pushing the next queue branch.
   - Return the newly landed base commit SHA from `own.land()` (from `mergePinned` / `landFallback` / `landedCommit`) and update `plan.base.sha` in place when landing succeeds cleanly.
   - Immediately start the next eligible unheld pick onto the updated `plan.base.sha` in the same pass so the next runner job begins within seconds of the merge commit, falling back to `again = true` only when the landing failed or detected an external base move.
2. **Webhook-fed wakeup stream on `kixel.quest` (`packages/server/src/main.ts`, `packages/server/src/shared/webhook.ts`):**
   - Expose a lightweight authenticated wakeup endpoint (e.g. SSE `GET /api/land-events?repo=<owner/repo>` protected by existing bearer token auth, `QUEST_QUERY_TOKEN_SHA256` or ingest token) that emits a tiny wake notification whenever `POST /webhooks/github` receives a relevant event for that repository (`check_run`, `check_suite`, `workflow_run`, `pull_request`, `merge_group`, `push`, `status`), requiring zero extra GitHub API calls.
   - Ensure the GitHub App webhook subscription includes `check_run` / `workflow_run` (or confirm via `/app/hook/config` and note any App permission/subscription update if absent).
   - Keep this server endpoint purely additive (no `server-skew` breakage); if the server is older or unreachable, the CLI falls back cleanly.
3. **Interruptible `daemonLoop` and adaptive fallback polling (`packages/cli/src/land-daemon.ts`, `packages/cli/src/land-watch.ts`):**
   - Replace `daemonLoop`'s fixed `delay = 60_000` sleep with an interruptible wait driven by:
     - the wakeup stream (when `kixel.quest` ingest/query target is configured), debounced briefly (e.g. 500ms-1s) to coalesce multi-job completion bursts and reconnecting with exponential backoff on disconnect; and
     - an adaptive fallback interval: shorter (e.g. 10s, respecting `quota` / `ETag` conditional reads) while a queue build or fixer is actively in progress and no live wakeup stream is connected, and 60s as a safety net when the stream is healthy or the queue is completely idle.
   - Keep `iteration()` returning a structured state (`idle` / `active` / `immediate`) instead of a bare boolean so `daemonLoop` knows whether a build is in flight.
4. **Verification:**
   - Add unit tests in `test/land-queue-*.test.ts`, `test/land-watch.test.ts`, and `packages/server/test/` covering: same-pass start of the next pick right after `own.land()` using the landed SHA; fallback to a fresh pass when landing sees a moved base; webhook wakeup interrupting `daemonLoop`'s wait within <1s; burst coalescing; clean fallback to adaptive polling when the wakeup stream disconnects or is unconfigured; and idle 60s safety-net polling.
   - Measure before/after green-to-land and land-to-next-build latency on a live queue and record the numbers in PR `## Validation`.

## Closes

- [#1743](https://github.com/kixel-ai/quest/issues/1743)

## Related

- [Run speculative parallel builds in quest land](/quest/m0/land-speculative-queue.md) - runs multiple picks concurrently across idle runners
