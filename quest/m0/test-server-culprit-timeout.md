# [S] Fix intermittent test-server culprit lookup failure and 60s setup timeout

## Goal

Reproduce and fix both intermittent `test-server` failures observed under `just test`: the 60s unnamed `beforeAll` / ClickHouse setup timeout and the visibility or ordering race that caused `packages/server/test/webhook.test.ts` to query GitHub for already-inserted merged PR `#63`, while keeping regression coverage proving failed ClickHouse reads never trigger GitHub fallback or negative `culprit_pulls` rows.

Non-goals: masking either failure by raising test timeouts, retrying assertions, or making webhook delivery block on culprit lookups.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1600](https://github.com/kixel-ai/quest/issues/1600)): ✅ plan in `m0` as active `test-server` flake breakage.

Verified on `main`:

- `packages/server/src/culprits.ts:30-57` runs `lookup()`, which already awaits the ClickHouse missing-row query (`v_breakage_references` anti-joined against `v_pulls WHERE state = 'merged'` and `culprit_pulls`) and throws before any `read()` runs if that query fails, while `lookups().schedule()` (`culprits.ts:68-89`) catches and logs failures for retry.
- `packages/server/test/webhook.test.ts:26-65` starts a throwaway ClickHouse server and runs `migrate()` in `beforeAll` (`packages/server/test/clickhouse.ts:29-121`), which Bun reports as `(unnamed)` on timeout; lines 301-320 insert merged `pulls` row `#63`, deliver a merge webhook (triggering an unawaited `void culprits.schedule()`), and then await `culprits.schedule()`.
- Because `lookup()` already throws on query failure, the `#63` miss is more likely a visibility or ordering race (such as `v_pulls` / async-insert visibility or concurrent `schedule()` execution under memory pressure, alongside the dashboard tests' `DB::Exception: Memory limit exceeded`), rather than a swallowed ClickHouse error.

Implementation notes:

- Separate the two failure modes and reproduce each locally (slowing only the code under test or constraining ClickHouse memory, never loading host CPU):
  - For the `#63` culprit lookup failure: trace and fix the visibility or ordering race that let `lookup()` miss `#63` after `insert(db, "pulls", [...])` (checking `v_pulls` deduplication/visibility, concurrent `schedule()` runs, and query errors under memory pressure), capturing the failing query/insert order before changing code.
  - Add targeted regression controls in `packages/server/test/webhook.test.ts` (or a culprit unit test): a failing ClickHouse query proves zero GitHub reads and zero `culprit_pulls` writes, alongside the merged-row-present and legitimately-missing controls.
  - For the 60s `(unnamed)` setup timeout: identify which `packages/server/test/*.test.ts` `beforeAll` / `startClickHouse()` / `migrate()` step stalls under concurrent `test-server` execution (check ClickHouse memory limits in `clickhouse.ts`, startup logging, or migration overhead) and fix the root cause while surfacing clear phase diagnostics if setup fails.

## Closes

- [#1600](https://github.com/kixel-ai/quest/issues/1600)
