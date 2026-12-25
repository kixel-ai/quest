# [M] Split slow test files and parallelize lifecycle-check

## Goal

Eliminate single-file wall-time stragglers across `packages/land`, `packages/cli`, `packages/server`, and `tests/e2e` under `bun test --parallel`, and parallelize `scripts/release/lifecycle-check.ts` so `lifecycle-js`, `lifecycle-bin`, release checks, and Windows tests finish 2.5–3× faster without dropping any test coverage.

Local per-file profiling on `origin/main` showed a small set of 15–33 s test files dominating multi-core wall time (`land-queue-4` 33.1 s, `cli/test/test` 30.9 s, `e2e/schema` 26.8 s, `land-queue-1` 23.1 s, `land-queue-sync` 22.2 s, `server/pages` 21.4 s, `cli/review-rounds-2` 21.0 s, `land-watch` 19.6 s, `server/ui` 17.6 s, `e2e/routing` 15.5 s, `server/identity` 13.5 s), while `scripts/release/lifecycle-check.ts:65-145` runs 3 layout fixtures, 33 `quest skill` spawns (11 repeated × 3 layouts), and 2 conflict fixtures sequentially via `execFileSync`/`spawnSync` (10.7–15.3 s Linux, 16.4 s Windows x64, 23–26 s Windows ARM64).

Non-goals: sharing a ClickHouse daemon across workers (owned by [shared-clickhouse-test-pool.md](/quest/m0/ci-speed/shared-clickhouse-test-pool.md)), splitting `packages/cli/test/gate.test.ts` (left untouched while active gate quests modify it to avoid merge churn), or dropping assertions from any test or lifecycle check.

## Plan

- **Split profiled single-file test stragglers into balanced ~10–12 s peer files (preserving 100% of test cases):**
  - `packages/land/test/`: split `land-queue-4.test.ts`, `land-queue-1.test.ts`, `land-queue-sync.test.ts`, and `land-watch.test.ts`, reusing `land-queue-helpers.ts` and `land-shared.ts`.
  - `packages/cli/test/`: split `test.test.ts` and `review-rounds-2.test.ts`. Leave `gate.test.ts` untouched to avoid conflicts with active gate quests ([gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md), [gate-short-job-memory.md](/quest/m0/gate-short-job-memory.md), [#2462](https://github.com/kixel-ai/quest/pull/2462)).
  - `tests/e2e/`: split `schema.test.ts` and `routing.test.ts` (reconciling [#2425](https://github.com/kixel-ai/quest/pull/2425) if already merged), and update `tests/e2e/package.json:6` from `--parallel=7` to `--parallel`.
  - `packages/server/test/`: split `pages.test.ts`, `ui.test.ts`, and `identity.test.ts`, and parallelize `pages.test.ts:61`'s sequential check loop using `concurrent()` from `packages/server/test/clickhouse.ts`.
- **Parallelize `scripts/release/lifecycle-check.ts` (`:65-145`):**
  - Note [#2454](https://github.com/kixel-ai/quest/pull/2454) modifies lines 44–65 (price-catalog check above the layout loop); rebase cleanly around it if merged.
  - Hoist the `quest skill <name>` checks out of the 3-layout loop (`claude`, `agents`, `both`) — skill output is layout-independent — reducing 33 redundant spawns to 11 run concurrently.
  - Convert the 3 layout fixtures (`claude`, `agents`, `both`) and 2 conflict fixtures (`.claude`, `.agents`) from synchronous `execFileSync`/`spawnSync` loops into concurrent async workers (`Promise.all` using async `spawn`/`execFile`), preserving isolated per-fixture subdirectories with spaces in their names, CRLF assertions, git worktree coverage, conflict refusal checks, and `finally` cleanup.
- **Verification:**
  - Verify total test counts in each split package match before and after splitting, and record before/after wall times for `packages/land`, `packages/cli`, `packages/server`, `tests/e2e`, `lifecycle-js`, and `lifecycle-bin` (target ~4 s Linux lifecycle).
  - Run `just check` and `just test`.

## Related

- [Share one parent-managed ClickHouse daemon across server and e2e test workers](/quest/m0/ci-speed/shared-clickhouse-test-pool.md) - sibling test runtime quest
- [Add bounded backfill around blocked heavy gate heads](/quest/m0/gate-bounded-backfill.md) - edits `packages/cli/test/gate.test.ts`
- [Normalize gate command families and stop short jobs from waiting on memory](/quest/m0/gate-short-job-memory.md) - edits `packages/cli/test/gate.test.ts`
