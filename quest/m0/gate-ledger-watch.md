# [S] Wake queued quest gate callers via ledger directory watch

## Goal

Replace the unconditional `POLL_MS` (250 ms) sleep between ledger checks in `quest gate` (`packages/cli/src/gate.ts`) with a directory-watch (`fs.watch`) wake hint on the ledger directory, keeping `POLL_MS` as the bounded fallback, so queued callers claim freed CPU budget well under 50 ms median without adding a daemon or causing wake storms.

Non-goals: introducing a background `quest daemon`, trusting watch events to grant capacity without re-running ledger rank/budget checks, or removing the bounded poll needed for dead-holder expiry and memory/PSI waits.

## Plan

Verified in code (`packages/cli/src/gate.ts:127,606-708,921-925`): queued callers sleep `POLL_MS = 250`, causing 107–154 ms median / 231–251 ms max handoff latency in `daemon.md`'s benchmark. Because `ledgerHost.publish()` writes `${uuid}.tmp`, hardlinks it to `${version}`, unlinks `.tmp`, and prunes older versions, each publish emits 3–4 filesystem events in the ledger directory.

Implementation:
1. **Testable wait hook on `Host` (`packages/cli/src/gate.ts`):**
   - Add an optional `wait?(afterVersion: number, ms: number, signal: AbortSignal): Promise<void>` on `Host` (defaulting to `sleep(ms, signal)` so `testHost`'s deterministic fake-clock tests in `test/gate.test.ts` remain untouched).
2. **Coalesced directory watch in `ledgerHost`:**
   - Watch the ledger directory (never a numbered version file's inode): register `fs.watch` *before* re-checking `latest() !== afterVersion` so a release during watcher setup is never missed.
   - Filter/coalesce events: ignore `.tmp` filenames when provided and wake only once `latest() !== afterVersion`; close the watcher immediately on wake, timeout (`POLL_MS`), or abort.
   - Handle a missing ledger directory (e.g. a priority waiter blocked on memory before any ledger publish) and watcher errors (`ENOSPC`/`EMFILE`/platform quirks) by falling back cleanly to `sleep(POLL_MS, signal)`.
   - Never grant capacity from a watch event alone; always re-run the existing ledger read, rank, and budget checks.
3. **Verification (`test/gate.test.ts` + handoff benchmark):**
   - Unit/integration tests covering: release occurring during watcher registration, suppressed or erroring watcher falling back to `POLL_MS`, and several waiters waking concurrently without over-admission.
   - Measure median/p95 handoff latency and waiter CPU under contention (including 20 concurrent waiters to verify no wake storm) on both Linux and macOS against `daemon.md`'s `<50 ms` handoff bar.

## Closes

- [#1886](https://github.com/kixel-ai/quest/issues/1886)

## Related

- [Measure residual quest overhead to decide whether quest daemon earns its cost](/quest/m1/daemon.md) - tracks whether `quest daemon` is still needed once handoff latency is fixed
