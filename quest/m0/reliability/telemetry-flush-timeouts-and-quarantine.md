# [S] Add telemetry fetch timeouts, corrupt-file quarantine, and non-destructive auth handling

## Goal

Prevent telemetry flush passes from hanging `passLock` indefinitely on stalled sockets, losing queued session records on transient HTTP 403 responses or 401 refusal markers, aborting entire queues on a single truncated JSON file, or dropping pending triggers on mid-pass crashes.

Non-goals: deleting retired breaker/non-ingest branches (tracked in [#2539](https://github.com/kixel-ai/quest/issues/2539)), changing `pr-state` 403 fallback to local review history on unserved repositories (deliberate behavior in `docs/review.md` and `packages/cli/test/writers.test.ts`), or changing the `host-metrics` wire schema (owned by [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit): ✅ harden telemetry flush timeouts, queue quarantine, non-destructive auth handling, and post-pass trigger ordering in `m0` (rejected: leaving destructive 403 queue wipes and unbounded flush sockets unfixed).

Implementation:

- **Bound all telemetry HTTP requests (`packages/cli/src/telemetry/send.ts`, `packages/cli/src/telemetry/host-logs.ts`, `packages/cli/src/telemetry/tokens.ts`)**:
  - Pass `AbortSignal.timeout(30_000)` to `fetch()` in `heartbeat()`, both `post()` functions, and `ingestGet()` (covering `coverage()` in `send.ts:612` and `host-logs.ts:202`) so no wedged socket can hold `flush/lock` and `scheduler.lock` indefinitely.
- **Post-pass trigger/throttle update (`packages/cli/src/telemetry/flush.ts`)**:
  - Record the pass start timestamp before running steps, and update `passedPath` / clear `flushRequest` (only if `flushRequest` mtime is not newer than pass start) *after* the pass completes, with signal handling so a `SIGTERM` mid-pass does not drop the trigger or lock out retries for 15 minutes.
- **Corrupt-file quarantine & atomic cursor writes (`packages/cli/src/telemetry/send.ts`, `packages/cli/src/review/queue.ts`)**:
  - Guard `JSON.parse(readFileSync(...))` in `queuedByUrl()` and `review/queue.ts:drain()`; move malformed `.json` files to a sibling `corrupt/` directory with a warning instead of aborting healthy queued files behind them.
  - Replace fixed `${path}.new` in `send.ts:writeCursor()` with `saveText()` UUID temp files.
- **Non-destructive 401/403 handling & per-repo isolation (`packages/cli/src/telemetry/send.ts`, `packages/cli/src/telemetry/host-logs.ts`, `packages/cli/src/review/queue.ts`, `packages/cli/src/pr/hold-owners.ts`)**:
  - On HTTP `403`, write **no** refusal marker and delete no queued records — only back off and warn so a transient proxy/WAF 403 never disables telemetry or destroys `pending/` / host-log records.
  - On HTTP `401`, keep the refusal marker keyed to the rejected token so the host stops hammering the server until the token rotates, and make `prepare()` skip (preserve) rather than settle/delete queued `pending/` stops while a 401 marker stands (bounded retention still prunes aged files); align `review/queue.ts` so 401/403 backs off and surfaces an auth failure rather than hot-looping forever.
  - In `hold-owners.ts`, isolate HTTP 404 per repository instead of aborting remaining repositories in the same flush pass.
- **Tests**: unit tests in `packages/cli/test/` covering timed-out `coverage()`/`heartbeat()`/`post()` fetches releasing `passLock`, corrupt `.json` quarantine in `pending/` and `reviews/`, 403 backing off without writing a refusal marker or deleting records, 401 marker skipping rather than deleting `pending/` stops until token rotation, post-pass `flushRequest` preservation on mid-pass error/new arrival, and per-repo 404 isolation in `hold-owners`.

## Related

- [#2539](https://github.com/kixel-ai/quest/issues/2539) - retired breaker/non-ingest cleanup in `telemetry/send.ts`
- [Harden local locks, atomic state writes, and gate supervision](/quest/m0/reliability/local-locks-and-gate-hardening.md) - shared `saveText()` and `acquire()` lock hardening
