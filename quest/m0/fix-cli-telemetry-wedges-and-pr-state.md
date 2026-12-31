# [S] Fix CLI telemetry wedges, pr-state batching, and host-log bugs

## Goal

Fix the verified CLI telemetry data-loss and permanent-wedge bugs in `packages/cli/src/telemetry/` (`pr-state.ts`, `send.ts`, `host-logs.ts`, `records.ts`): `pullStates()` exceeding `PR_STATE_REPOSITORIES` (25), non-JSON 200 crashes in `reviewedPull()`, corrupt heartbeat files permanently bricking host heartbeats, oversized host-log entries wedging draining, same-millisecond host-log overwrites (preserving oldest-first drain order), `pinnedGroups` wrong-`groupId` cleanup, quarantined unpriced sessions re-queuing forever, and duplicate `sentBranches()` entries.

Non-goals: decomposing `telemetry/send.ts` into sub-modules (tracked in `/quest/m1/split-telemetry-sender-and-server-health.md`), bumping `token-max` (`#3010`), or contracting retired host-metrics wire fields (`/quest/m1/slim-quest/slim-host-metrics-and-sender.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ isolate `packages/cli/src/telemetry/` wedge and batching fixes into a focused `[S]` quest so CLI hosts stop bricking heartbeats or wedging host-log drains independently of server changes (rejected: using bare `randomUUID()` queue filenames that would break oldest-first drain order; bundling server broker changes into the same PR).

- **Fix `pr-state.ts` batching and error handling (`packages/cli/src/telemetry/pr-state.ts:48-86,102-109`):**
  - Partition `pullStates()` chunks by **both** `PR_STATE_REFS` (100) and `PR_STATE_REPOSITORIES` (25) so multi-repo calls never fail with HTTP 400.
  - Wrap `JSON.parse` failures on non-JSON HTTP 200 responses (e.g. proxy/Access HTML) as `PrStateUnavailableError` so `reviewedPull()` warns and falls back cleanly.
- **Fix heartbeat bricks and `pinnedGroups`/`remembered` bugs (`packages/cli/src/telemetry/send.ts:113-254,747-916,1254-1335`):**
  - In `readBeat()` / `heartbeat()`, quarantine corrupt/truncated `.json` files in `heartbeat/<digest>/ended/` and `last.json` (matching `queuedByUrl()`) so one bad file cannot permanently stop host heartbeats.
  - Use each stop's own `groupId(q.pending)` on `elsewhere`, `missing`, and success cleanup (`send.ts:789,814,915-916`) after `pinnedGroups` moves.
  - Exclude `dropped`/quarantined records from `remember()` (`send.ts:914-916`), and skip `remembered/` entries whose `pending.url` does not match the current `QUEST_INGEST_URL` in `requeueRepriced()` (`send.ts:1286-1335`).
- **Fix host-log wedges, collisions, and `sentBranches` (`packages/cli/src/telemetry/host-logs.ts:75-135,206-326`, `records.ts:135-147`):**
  - In `drainLog()`, quarantine/skip a single valid entry exceeding `budget.bytes` when `lists` is empty instead of returning without advancing `offset`.
  - Name queued upload files `${now}-${randomUUID()}.json` (preserving `drainQueue()`'s lexicographic oldest-first drain order while preventing same-millisecond overwrites), and reset `retry` backoff after a successful upload inside `drainQueue()`.
  - In `records.ts:135-147` (`sentBranches`), deduplicate `start.branch` against branches already present in `reached`.
- **Proof & verification:**
  - Add direct tests for `pullStates()` (>25 repos, non-JSON HTTP 200), `send.ts` (corrupt heartbeat, `pinnedGroups` cross-group cleanup, quarantined unpriced records, `QUEST_INGEST_URL` switch), `host-logs.ts` (oversized entry, same-ms oldest-first ordering, partial-success backoff reset), and `sentBranches()` overlap.
  - Run `just gate`.

## Related

- [telemetry: bump token-max past #578/#579 and isolate repricing/scan backoff from first uploads](https://github.com/kixel-ai/quest/issues/3010) - separate `token-max`/backoff follow-up
