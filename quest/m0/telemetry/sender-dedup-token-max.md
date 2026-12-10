# [XS] Deduplicate token-max runs across mixed URL buckets in quest records sender

## Goal

Run `token-max sessions` at most once per routed destination (and reuse exports across distinct destinations that share an identical `since` cutoff) in a `quest records sender` pass when `pending/` holds stops queued for multiple `queuedFor` URLs (such as pre-cutover `https://kixel.quest` and post-cutover `https://next.kixel.quest/ingest`), while preserving independent accounting windows, `prepare()` checks, retries, and acknowledgments across distinct destinations.

Non-goals: widening a distinct destination's `since` window across cutoffs (which breaks per-destination resumed-session cost accounting in `test/send.test.ts:1752`), merging uploads across distinct destinations, or adopting `--session`/`--harness` flags (tracked separately in [Use token-max --session and --harness filters in implementer, sender, and usage](/quest/m0/telemetry/token-max-targeted-sessions.md)).

## Plan

Verified in `packages/cli/src/send.ts:593-625` and `791-810`: `sendOnce()` iterates `for (const [url, records] of queued)` and calls `prepare()` then `sendTo()`, and `sendTo()` invokes `deps.sessions(new Date(since))` independently for each `queuedFor` key. When `pending/` mixes pre- and post-cutover URLs, each pass runs `token-max sessions` twice back-to-back (~47% of passes on an agent host, adding 18-75 s wall time and 7-23 CPU-s per pass).

- Preserve per-destination token accounting windows (`test/send.test.ts:1752` asserts that a resumed session's uploaded cost for one destination is independent of another destination's earlier `since` cutoff, because `token-max` aggregates requests from `since`):
  1. Never widen a distinct destination's `since` cutoff to another destination's earlier window; across distinct destinations, reuse a cached read-only `Session[]` export within the pass only when `since` is identical.
  2. When multiple `queuedFor` buckets route via `routeFor(queuedFor, current)` to the same ingest destination and token (the cutover case, where pre- and post-cutover stops already share one upload group and backoff state), prepare eligibility per bucket and coalesce their stops into one `sendTo()` pass on that shared destination so `token-max sessions` runs once and backoff updates stay consistent.
  3. Keep `prepare()`, destination/token selection, retries, backoff, `deps.waits(since)`, `deps.calls(since)`, and PR `from` cursors independent for distinct destinations.
- Verification: add unit tests in `test/send.test.ts` with synthetic `pending/` queues holding pre- and post-cutover URLs routing to the same ingest destination, plus distinct destinations with both identical and differing `since` cutoffs and a held-back destination, asserting: (a) mixed cutover URLs routing to one destination invoke `deps.sessions` once; (b) distinct destinations with identical `since` invoke `deps.sessions` once; (c) distinct destinations with different `since` keep separate calls and preserve `test/send.test.ts:1752`; (d) the new test fails before the fix.

## Closes

- [#1714](https://github.com/kixel-ai/quest/issues/1714)

## Related

- [Use token-max --session and --harness filters in implementer, sender, and usage](/quest/m0/telemetry/token-max-targeted-sessions.md) - complementary targeted-export optimization once token-max ships the new flags
