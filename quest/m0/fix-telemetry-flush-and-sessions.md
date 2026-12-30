# [S] Fix telemetry flush locking, price-catalog 401 handling, and targeted token-max fallback

## Goal

Fix the concrete reliability and lock-bound regressions in `quest records flush` and `token-max` session reading from [#2897](https://github.com/kixel-ai/quest/pull/2897), [#2898](https://github.com/kixel-ai/quest/pull/2898), and [#2919](https://github.com/kixel-ai/quest/pull/2919), and remove the stale price-catalog mention in `design/theme.md`.

Non-goals: changing server ingest schemas or endpoints, re-bundling price catalogs in `packages/cli`, or editing `CONTRIBUTING.md`.

## Plan

Implementation details:

1. **HTTP 401 refusal handling on `GET /ingest/prices` (`packages/cli/src/telemetry/send.ts` — [#2898](https://github.com/kixel-ai/quest/pull/2898)):**
   - In `sendTo()` (`packages/cli/src/telemetry/send.ts:684-696`), check `error instanceof Refused && error.status === 401` on `prices.catalog()` / `prices.key()` failures and call `refuseAll(origin, 0)` instead of applying per-group backoff (matching `prepare()`, `postIngest()`, and `heartbeat()`).
   - In `sendOnce()` (`packages/cli/src/telemetry/send.ts:390-403`), avoid pushing `Refused(401)` from `requeueRepriced()` into `out.failures` (or invoke `refuse()` cleanly) so `finish()` does not overwrite the clean refusal notice and exit 1 when remembered incomplete sessions exist.
   - Add `${URL_}/ingest/prices` to the HTTP 401 refusal test in `packages/cli/test/send-failures.test.ts:28-46`.
2. **`passLock` leak, heartbeat unlink race, backfill timeout & flaky tests (`packages/cli/src/telemetry/flush.ts`, `send.ts`, `scripts/records/backfill.ts` — [#2897](https://github.com/kixel-ai/quest/pull/2897)):**
   - In `duePass()` (`packages/cli/src/telemetry/flush.ts:119-133`), wrap `nextPass(deps)`, `existsSync(failedPath)`, and `log()` inside `try/finally` releasing `passLock` (releasing before `heartbeatPass()` via a released flag/helper) so `passLock` and the Windows lock helper cannot leak if `nextPass()` or `log()` throws.
   - Fix the concurrent-unlink race between `noteEnded()` (`passLock`) and `heartbeat()` (`heartbeatLock`) (`packages/cli/src/telemetry/send.ts:120-133, 215-223`): handle per-file `ENOENT` inside `readBeat()`'s directory loop instead of resetting `ended = []` on any missing entry, have `noteEnded()` check `existsSync(beatEndedPath(...))` (or write with `flag: "wx"` ignoring `EEXIST`) without reading `last.json` or the full directory, and remove the wasted `readBeat()` before `writeBeatLast()` in `heartbeat()` (`send.ts:262-263`).
   - In `scripts/records/backfill.ts:61`, pass `TOKEN_MAX_VERSION_TIMEOUT` (10s) rather than `BACKFILL_TOKEN_MAX_TIMEOUT` (3h) to `pricingKey()`.
   - De-flake `packages/cli/test/sessions.test.ts:100-136` by waiting on child marker files before arming the timeout/SIGTERM signal instead of racing 50ms/100ms shell startup under load, and add the two tests planned in [#2895](https://github.com/kixel-ai/quest/pull/2895) (replay-after-timeout and held-`passLock` heartbeat 500/401) to `packages/cli/test/send-flush.test.ts`.
3. **Eliminate unintended full-host `token-max` fallback & bound `readSessions()` total time (`packages/cli/src/telemetry/send.ts`, `sessions.ts` — [#2919](https://github.com/kixel-ai/quest/pull/2919)):**
   - In `readSessions()` (`packages/cli/src/telemetry/send.ts:666-677`), narrow `borrowers` so an unfiltered full-host scan triggers only for sessions whose checkout directory is actually gone (`!existsSync(s.cwd)`), skip sub-agents whose parent in the same `cwd` is already in `listed`, ignore context-only wait-peers/ancestors that are not emitted, and prevent a failed/deleted group's borrower from forcing a full scan for an unrelated surviving group (`groupsFor(new Set(borrowers), true)`).
   - Thread a shared pass deadline (`< RECORDS_INTERVAL`, 15m) across all sequential `deps.sessions(...)` rounds in `readSessions()` (`send.ts:578-679`, `sessions.ts:160`) so 1 initial + 4 context + 1 fallback scan cannot hold `passLock` for up to 60 minutes.
4. **Stale doc cleanup (`design/theme.md:10` — [#2900](https://github.com/kixel-ai/quest/pull/2900) / [#2898](https://github.com/kixel-ai/quest/pull/2898)):**
   - Remove `"and price catalog"` from `design/theme.md:10` (prices now live in `packages/server/assets/prices/`).

Tests: update and add unit tests in `packages/cli/test/send-failures.test.ts`, `packages/cli/test/send-flush.test.ts`, `packages/cli/test/send-sessions.test.ts`, and `packages/cli/test/sessions.test.ts`; verify `just check` and `just test`.
