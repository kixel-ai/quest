# [M] Fix pages.test.ts EXPLAIN timeout, parallelize ClickHouse views, and split server and e2e suites

## Goal

Fix the loaded-host 60 s wall-clock timeout in `packages/server/test/pages.test.ts` ([kixel-ai/quest#2546](https://github.com/kixel-ai/quest/issues/2546)), eliminate `tests/e2e/schema.test.ts`'s redundant second ClickHouse server boot, split `packages/server/migrations/views.sql` into dependency-layered per-domain SQL files applied concurrently per layer, and split the heavy server suites so both `packages/server` and `tests/e2e` finish cleanly in ~8–12 s even on loaded hosts.

Non-goals: dropping ClickHouse coverage, weakening the breakage-fold `EXPLAIN` invariant, or changing production ClickHouse view semantics or column contracts (view retirements stay in [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)).

## Plan

Decided 2026-12-25 (maintainer authorization, inner-loop audit): ✅ fix the root cause of [kixel-ai/quest#2546](https://github.com/kixel-ai/quest/issues/2546) (running `EXPLAIN` over a 16-day seeded database under an inconsistent 60 s wall timeout), split `views.sql` into layered per-domain files for both concurrent migration speedup and conflict reduction (187 KB / 101 views, 16 commits in 7 days), share `sharedClickHouse()` for read-only e2e schema tests, and split `pages.test.ts` / `ui.test.ts` across more slots (rejected: only bumping the timeout without fixing why `EXPLAIN` takes 23 s idle; keeping 101 views in one monolithic `views.sql`).

Measured baseline:
- `packages/server/test/pages.test.ts:39-57` runs `EXPLAIN` on every dashboard page and query against the populated 16-day seeded database (`23 s` even on an idle host, hitting `packages/server/package.json`'s `--timeout 60000` on loaded hosts -> [kixel-ai/quest#2546](https://github.com/kixel-ai/quest/issues/2546), whereas `scripts/test.ts` and `packages/core` use `--timeout 300000` and rely on CPU budgets in `packages/test-support/src/budget.ts`).
- `packages/server` (17.5–34.1 s wall, 96.4 s sum): 5 files account for 90% of work (`pages.test.ts` 22.1 s, `ui.test.ts` 20.9 s, `webhook.test.ts` 16.4 s, `identity.test.ts` 15.0 s, `health.test.ts` 12.4 s), forced into two waves by `--parallel=4`, with every slot executing 101 `CREATE OR REPLACE VIEW` statements sequentially in `packages/server/src/migrate.ts`.
- `tests/e2e` (9.6–21.1 s wall): `tests/e2e/schema.test.ts` (19.5 s, 31 tests) boots a dedicated private ClickHouse server via `startClickHouse()` even though only a handful of tests mutate server-wide roles or migrations while the remaining view/query tests only need isolated databases on `sharedClickHouse()`.

Implementation:

- **Fix `pages.test.ts` breakage-fold `EXPLAIN` test and align wall timeout (`packages/server/test/pages.test.ts`, `packages/server/package.json`, `tests/e2e/package.json`)**:
  - Run `"no read plans more than one breakage fold of its own"` against a fresh empty (or minimal single-row) migrated database on `sharedClickHouse()` — query planning (`EXPLAIN`) checks view/query AST expansion and does not need ClickHouse to evaluate scalar subqueries over 16 days of seeded rows (verify the plan still exposes every `breakage_reports` scan on an empty migrated database, adding one dummy breakage row only if ClickHouse elides empty-table scalar subqueries).
  - Align `packages/server/package.json` and `tests/e2e/package.json` `--timeout` to `300000` (matching `scripts/test.ts` and `packages/core`, where per-test CPU budgets bound slow regressions and the wall timeout only catches hangs) and bump `packages/server/package.json` from `--parallel=4` to `--parallel=6` (or honor `QUEST_WORKERS` if landed).
- **Split `packages/server/migrations/views.sql` into dependency-layered domain files (`packages/server/migrations/views/`, `packages/server/src/migrate.ts`)**:
  - Replace the single 187 KB `packages/server/migrations/views.sql` with focused per-domain SQL files under `packages/server/migrations/views/` (e.g., `00_base/*.sql`, `10_aggregates/*.sql`, `20_ui/*.sql` — or explicit dependency-ordered layer directories/prefixes where views in layer `N` depend only on tables and views in layers `< N`).
  - Update `views()` and `migrate()` in `packages/server/src/migrate.ts` (and `nix/server.nix` / `packages/server/test/server-migrations.test.ts`) to discover view files by layer, validate that no view references a same-layer or later-layer view (or topologically verify from SQL `FROM`/`JOIN` references), and execute all views within each layer concurrently over ClickHouse HTTP connections so every test database slot and server startup applies all 101 views in parallel waves instead of 101 serial round-trips.
  - Keeping views in per-domain files also breaks the 16-commits/7-day merge-conflict magnet on `views.sql`.
- **Split `tests/e2e/schema.test.ts` and heavy server test files**:
  - Split `tests/e2e/schema.test.ts` into:
    - Read-only / database-scoped schema and view tests running on `sharedClickHouse()` (zero extra ClickHouse boot).
    - A small `tests/e2e/schema-roles.test.ts` (or `schema-migrate.test.ts`) booting a private `startClickHouse()` only for tests that mutate global roles, settings profiles, or partial-migration restarts.
  - Split `packages/server/test/pages.test.ts` and `packages/server/test/ui.test.ts` by dashboard domain so no single worker sits at 20+ s and all 6 parallel slots balance evenly.
- **Verification**:
  - Verify the breakage-fold `EXPLAIN` test still catches a deliberate double `breakage_reports` fold (confirming the invariant is undiminished on the minimal DB) and runs in <2 s instead of 23 s.
  - Verify `packages/server/test/server-migrations.test.ts`, `packages/server` suite, `tests/e2e` suite, `nix build .#checks.<system>.server`, and `just check && just test` all pass cleanly.

## Closes

- [kixel-ai/quest#2546](https://github.com/kixel-ai/quest/issues/2546)

## Related

- [kixel-ai/quest#2505](https://github.com/kixel-ai/quest/pull/2505) - prior ClickHouse test/server work
- [kixel-ai/quest#2506](https://github.com/kixel-ai/quest/pull/2506) - prior ClickHouse test/server work
- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - retires legacy views and queries in `packages/server/migrations/`
