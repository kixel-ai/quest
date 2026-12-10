# [XS] Deduplicate token-max runs across mixed URL buckets in quest records sender

## Goal

Run `token-max sessions` at most once per `quest records sender` pass when `pending/` holds stops queued for multiple `queuedFor` URLs (such as pre-cutover `https://kixel.quest` and post-cutover `https://next.kixel.quest/ingest`), while preserving independent `prepare()` checks, upload groups, retries, and acknowledgments.

Non-goals: merging upload payloads across different `queuedFor` buckets or adopting `--session`/`--harness` flags (tracked separately in [Use token-max --session and --harness filters in implementer, sender, and usage](/quest/m0/telemetry/token-max-targeted-sessions.md)).

## Plan

Verified in `packages/cli/src/send.ts:593-625` and `791-810`: `sendOnce()` iterates `for (const [url, records] of queued)` and calls `prepare()` then `sendTo()`, and `sendTo()` invokes `deps.sessions(new Date(since))` independently for each `queuedFor` key. When `pending/` mixes pre- and post-cutover URLs, each pass runs `token-max sessions` twice back-to-back (~47% of passes on `mini`, adding 18-75 s wall time and 7-23 CPU-s per pass).

- Share the read-only local `token-max` export across all ready buckets in `sendOnce()`, keeping `prepare()`, destination/token selection, grouping, retries, backoff, `deps.waits(ready.since)`, `deps.calls(ready.since)`, and PR `from` cursors strictly independent per bucket:
  1. Call `prepare()` for every `[url, records]` bucket in `queued` first, collecting each ready bucket while keeping per-URL `try/catch` isolation so one destination's failure never blocks another.
  2. When at least one bucket is ready, compute `minSince = Math.min(...readyList.map((r) => r.since))` and invoke `deps.sessions(new Date(minSince))` once; pass the shared read-only `Session[]` into each `sendTo()` call, where each bucket still filters only its own queued sessions and uses its own `ready.since` for waits, calls, and PR cursors.
  3. Preserve per-bucket error isolation if a shared export fails (falling back per bucket if a wider window could fail while a narrower bucket would succeed).
- Verification: add unit tests in `test/send.test.ts` with synthetic `pending/` queues holding both pre- and post-cutover URLs plus a third held-back/refused destination, asserting `deps.sessions` runs once with the minimum `since`, payloads and retry state stay identical, no extra send occurs for the held-back destination, and the test fails before the fix.

## Closes

- [#1714](https://github.com/kixel-ai/quest/issues/1714)

## Related

- [Use token-max --session and --harness filters in implementer, sender, and usage](/quest/m0/telemetry/token-max-targeted-sessions.md) - complementary targeted-export optimization once token-max ships the new flags
