# [M] Isolate telemetry repricing and per-group scan backoff from fresh first-uploads

## Goal

Decouple historical repricing from fresh first-uploads in `packages/cli/src/telemetry/send.ts` and isolate scan windows, budgets, failures, and backoffs per group and per lane so a slow or failing repository or a historical reprice scan can never delay, widen, or back off unrelated fresh uploads.

Non-goals: bumping the `token-max` flake pin (Part 1 of `#3010`, handled in a separate `[XS]` Fix PR), raising global scan timeouts, adding a host timer to clear backoffs, or changing the Kixel Quest `/ingest/records` wire contract.

## Plan

Decided 2026-12-31 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3010](https://github.com/kixel-ai/quest/issues/3010) Part 2 from `kixel-ai/dotfiles#2082`): ✅ separate fresh first-uploads from historical repricing and isolate per-group scan budgets and backoffs in `packages/cli/src/telemetry/send.ts`, paired with a separate `[XS]` Fix PR for the `token-max` flake pin bump (rejected: raising global scan timeouts or adding a dotfiles timer to clear backoffs, which masks starvation and adds host timer drift; leaving repriced stops mixed into `pending/` with a global `Math.min` `since`; bundling the `token-max` pin bump with the `send.ts` refactor).

- **Root cause verified in code**:
  - `sendOnce()` (`packages/cli/src/telemetry/send.ts:416-462`) calls `requeueRepriced()` (`:452`, `:1354-1396`), which writes weeks-old repriced stops into shared `pending/` with `resent: true` (`packages/cli/src/telemetry/queue.ts:21-45`) and immediately advances `remembered` `incomplete` markers before upload succeeds.
  - `prepare()` (`send.ts:499-602`) pools fresh and repriced stops together by `groupId` (`:320`), applies one shared backoff per `groupId`, and computes a single global `since = Math.min(...)` across all eligible groups (`:601`).
  - `readSessions()` (`send.ts:608-625`) shares one `deadline = deps.now() + TOKEN_MAX_TIMEOUT` (`10m` in `packages/cli/src/telemetry/sessions.ts:160`, inside the `15m` `RECORDS_INTERVAL` in `packages/cli/src/telemetry/start-flush.ts:10`) and runs one shared `initial = await scan({ roots: [...requested] })` across every group; any `readSessions()` failure blankets `failed()` backoff across every participating group (`send.ts:745-747`).
- **Separate fresh first-uploads from historical repricing**:
  - Execute `sendOnce()` in two ordered lanes/phases so fresh uploads always run first with their own tight `since` window and dedicated budget, never widened or starved by historical repricing:
    1. **Fresh lane (Phase 1)**: processes fresh stops in `pending/` (`!pending.resent`, plus `retryRead()` retries explicitly marked `lane: "fresh"` on the `PendingFile` so unreadable-transcript retries stay in Phase 1 while keeping `resent: true` to suppress duplicate `noteEnded` heartbeats).
    2. **Reprice lane (Phase 2)**: processes eligible `remembered/` sessions whose `incomplete !== pricing` directly (storing reprice-side `retriedRead?: boolean` on `Remembered` rather than writing repriced stops into `pending/`), plus any pre-existing legacy `pending.resent` files without `lane: "fresh"` (including legacy `resent && retriedRead` files left behind by older `quest` versions, so no retried historical reprice can ever enter Phase 1 and widen a fresh group's `since` window). Prune expired (`start <= cutoff`) or missing-transcript `remembered/` entries without mixing them into Phase 1.
  - Keep a broken `remembered/` entry or failed `pricingKey()` probe from blocking Phase 1 fresh uploads (preserving existing behavior in `packages/cli/test/send-pricing.test.ts:251-270`).
- **Isolate per-group scan execution, deadlines, and backoff state**:
  - Run `readSessions()` per group (each with its own `since = Math.min(...)` over only that group's stops in the active lane) instead of one global scan across all groups, keeping common-case fresh uploads fast within the 15-minute `RECORDS_INTERVAL`.
  - Derive per-group scan budgets cleanly inside one `passDeadline = deps.now() + TOKEN_MAX_TIMEOUT` (10m) without starving legitimately slow healthy groups:
    - Order fresh groups by newest `since` first (narrowest scan window first) so fast healthy groups finish in seconds and leave almost the entire budget for slower groups.
    - Give each fresh group `Math.floor(remainingBudget / remainingFreshGroups)` (clamped to `>= 1` ms): if a wedged group stalls, it times out and backs off only itself without exhausting the pass before siblings run, while the last/lone fresh group receives the **full** `remainingBudget` (up to `TOKEN_MAX_TIMEOUT` = 10m), so a legitimately slow healthy group (e.g. a 7-minute scan) succeeds once siblings drain rather than hitting a fixed fractional cap on every retry.
    - Phase 2 repricing runs only within `remainingBudget = Math.max(0, passDeadline - deps.now())` using the same `remainingBudget / remainingRepriceGroups` split; when the pass budget is exhausted before all reprice groups run, defer the remaining reprice groups without backing off fresh uploads and call `requestFlush(deps.env)` (matching `retryRead()` and the moved-repository 422 path in `send.ts`) so the next scheduled pass drains them even on an idle host.
  - Key backoff files by `(groupId, lane)` (`fresh` vs `reprice`) so a timeout or failure in one group or in repricing backs off only that `(groupId, lane)` while unrelated groups—and fresh uploads for the same group—still upload in the same pass. Keep `nextRetry()` (`send.ts:1218`) inspecting all files in `backoff/`, and keep 401 token refusal clearing backoffs across both lanes.
  - Keep `noteGroup()` backoff behavior scoped to the fresh lane: a fresh group in backoff still notes non-resent stops under `readServed`, whereas reprice-lane backoff never emits `noteEnded` and never holds back fresh stops for that repository.
- **Preserve crash/restart idempotence, permanent-drop cleanup, and session attribution**:
  - On retryable failures (crash, timeout, transient upload error, `Interrupted`), never settle pending stops or advance `remembered` `incomplete` markers until after confirmed upload succeeds, so the session retries cleanly without losing attribution or silently marking it repriced.
  - Preserve permanent-drop cleanup (`settle()` / `forget()`): still forget sessions refused permanently with 422, expired/missing-transcript `remembered/` sessions, and sessions still unlisted by `token-max` after one retry (`send.ts:831-838`), so permanently unuploadable remembered sessions cannot rescan on every pass until the 90-day cutoff.
  - Never double-count heartbeats (`noteEnded`) on repriced resends or `retryRead` retries.
  - Preserve `flush.ts` locking (`passLock` / `withPassLock` in `packages/cli/src/telemetry/flush.ts:116-143,190-208`) and `failedPath` / `nextRetry` coordination.
- **Verification**:
  - Add bounded unit and integration tests in `packages/cli/test/send-sessions.test.ts`, `packages/cli/test/send-failures.test.ts`, `packages/cli/test/send-pricing.test.ts`, and `packages/cli/test/send-flush.test.ts` covering:
    1. One slow or failing group alongside healthy fresh groups: only the failing group backs off; healthy groups scan with their own `since` and upload in the same pass; a lone slow healthy group gets the full remaining budget.
    2. Historical repricing alongside fresh uploads: fresh uploads run first with their own tight `since` and succeed even when repricing fails or times out; retried repriced stops (including legacy `resent && retriedRead` files) stay out of Phase 1; deferred reprice groups call `requestFlush()` so a quiet host finishes them.
    3. Backoff expiry and isolation across groups and between fresh vs. reprice lanes (`nextRetry` + independent recovery).
    4. Crash/restart idempotence and permanent cleanup: mid-pass retryable failure or `Interrupted` leaves fresh stops queued and `remembered` `incomplete` unchanged until confirmed upload; permanent 422 and twice-unlisted remembered sessions are forgotten; repriced resends never emit duplicate `noteEnded` heartbeats.
    5. Concurrent sender / `passLock` behavior under slow scans and lane retries.
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3010](https://github.com/kixel-ai/quest/issues/3010) - isolate telemetry repricing and per-group scan backoff from fresh first-uploads
