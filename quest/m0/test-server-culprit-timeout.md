# [S] Fix intermittent test-server culprit lookup failure and 60s setup timeout

## Goal

Reproduce and fix both intermittent `test-server` failures observed under `just test`: the 60s unnamed `beforeAll` / ClickHouse setup timeout and `packages/server/test/webhook.test.ts` querying GitHub for already-inserted merged PR `#63` under memory pressure, ensuring failed ClickHouse reads fail loud and never trigger GitHub fallback or negative `culprit_pulls` rows.

Non-goals: masking either failure by raising test timeouts, retrying assertions, or making webhook delivery block on culprit lookups.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1600](https://github.com/kixel-ai/quest/issues/1600)): ✅ plan in `m0` as active `test-server` flake breakage.

Verified on `main`:

- `packages/server/src/culprits.ts:30-57` runs `lookup()`, which awaits the ClickHouse missing-row query (`v_breakage_references` anti-joined against `v_pulls WHERE state = 'merged'` and `culprit_pulls`) before calling `read()` for each missing culprit, and `lookups().schedule()` (`culprits.ts:68-89`) catches and logs failures for retry.
- `packages/server/test/webhook.test.ts:26-65` starts a throwaway ClickHouse server and runs `migrate()` in `beforeAll` (`packages/server/test/clickhouse.ts:29-121`), which Bun reports as `(unnamed)` on timeout; lines 301-320 insert merged `pulls` row `#63`, deliver a merge webhook (which triggers an unawaited `void culprits.schedule()`), and then await `culprits.schedule()`.
- The failing run also logged `DB::Exception: Memory limit exceeded` from ClickHouse in the dashboard tests; check whether parallel `test-server` files contend on memory/startup or whether a ReplacingMergeTree/async-insert visibility or error-handling edge case lets `lookup()` miss `#63`.

Implementation notes:

- Separate the two failure modes and reproduce each locally (slowing only the code under test or constraining ClickHouse memory, never loading host CPU):
  - For the `#63` culprit lookup failure: trace why `lookup()` queried `#63` after `insert(db, "pulls", [...])` (check `v_pulls` deduplication/visibility, concurrent `schedule()` calls, and ClickHouse error propagation). Fix any root-cause race or error-swallowing bug so a failed ClickHouse read never falls back to GitHub or writes a negative `culprit_pulls` row.
  - Add targeted controls in `packages/server/test/webhook.test.ts` (or a culprit unit test): a failing ClickHouse query proves zero GitHub reads and zero `culprit_pulls` writes, alongside the merged-row-present and legitimately-missing controls.
  - For the 60s `(unnamed)` setup timeout: identify which `packages/server/test/*.test.ts` `beforeAll` / `startClickHouse()` / `migrate()` step stalls under concurrent `test-server` execution (check ClickHouse memory limits in `clickhouse.ts`, startup logging, or migration overhead) and fix the root cause while surfacing clear phase diagnostics if setup fails.

## Closes

- [#1600](https://github.com/kixel-ai/quest/issues/1600)
