# [S] Drop quest_snapshots once its compact replacements have proved out

## Goal

Drop the unused `quest_snapshots` ClickHouse table (using `DROP TABLE IF EXISTS quest_snapshots SETTINGS max_table_size_to_drop = 0`) and prune the obsolete `quest_snapshots` compaction comparison tests and fixtures once `quest_current`, `quest_changes`, and `quest_daily_counts` have proved out in production.

## Scheduled

- 2027-01-18 - let PR #2870's compact quest tables (quest_current, quest_changes, quest_daily_counts) soak in production for ~3 weeks before dropping the quest_snapshots backfill source

## Plan

Decided 2026-12-27 (maintainer, `/quest-import` of [#2874](https://github.com/kixel-ai/quest/issues/2874)): ✅ plan a scheduled drop (`Scheduled: 2027-01-18`) rather than attaching a ClickHouse TTL (keeps an unused table and schema baggage) or closing #2874 (loses tracking of the ~1.38M-row cleanup). Because `quest_snapshots` is the sole backfill source for `quest_current`, `quest_changes`, and `quest_daily_counts` (`packages/server/migrations/0019_quest_history.sql:1-2,114`, replaced on the write path by `storeTree()` in `packages/server/src/shared/tree.ts:82-235`), dropping it is irreversible. Note that `destructive_migration` (`packages/core/src/pr-policy.ts:607-612`) only runs in `cli_auto_enqueue` (`quest pr ready`), not in `LAND_ORDER.auto_land` or `queue_tick` (`packages/core/src/pr-policy.ts:424-441`); to guarantee `quest pr land --auto` cannot land the drop without human verification, the implementation PR must hand back with a `Maintainer (action):` item in the PR body's `## Waiting` requiring confirmation that production quest, milestone, and burndown pages look right before landing.

Implementation:

- **Add the drop migration:**
  - Add the next sequential idempotent ClickHouse migration after `0022_stored_views.sql` (e.g., `packages/server/migrations/0023_drop_quest_snapshots.sql`) running:
    ```sql
    DROP TABLE IF EXISTS quest_snapshots SETTINGS max_table_size_to_drop = 0;
    ```
  - `IF EXISTS` satisfies the migration idempotency test in `packages/server/test/server-migrations.test.ts:68-71`; `SETTINGS max_table_size_to_drop = 0` avoids ClickHouse's table-size drop guard.
- **Preserve clean-schema replay parity:**
  - Add `'quest_snapshots'` to the `excluded` legacy dropped-table list in `tests/e2e/schema-migrate.test.ts:156`.
  - Do **not** edit `packages/server/migrations/0001_schema.sql:52`, which still defines `quest_snapshots` for replay parity (`tests/e2e/schema-migrate.test.ts:116-169`).
- **Rework `populate()` in `packages/server/test/fixture.ts:37-80` for post-drop schemas:**
  - `populate()` (`packages/server/test/fixture.ts:37-43`, called by `servePages()` in `packages/server/test/site.ts:21-24` and the dashboard benchmarks on fully migrated databases) currently runs `telemetry()` (which inserts into `quest_snapshots` at `fixture.ts:70`) and then replays `0019_quest_history.sql`'s `INSERT ... FROM quest_snapshots`.
  - Split or gate the `quest_snapshots` insert in `telemetry()` so it runs only on pre-0019 schemas (for `packages/server/test/volume.test.ts:20-41` and `packages/server/test/compaction.test.ts`'s pre-0019 migration test), and update `populate()` to seed `quest_current`, `quest_changes`, and `quest_daily_counts` directly without `quest_snapshots`.
- **Prune `quest_snapshots`-dependent compaction comparisons and fixtures:**
  - Remove **only** the `quest_snapshots`-dependent portions of `packages/server/test/compaction.test.ts` and `packages/server/test/fixtures/before-compaction.sql`, keeping `sessions.raw`, monthly-partition, and refresh coverage intact:
    - In `packages/server/test/fixtures/before-compaction.sql:1-228,444`: drop `old_v_burndown`, `old_v_quests`, and `old_v_milestones`; update `old_red_streaks` (`before-compaction.sql:444`) to read `v_quests` instead of `old_v_quests`, and update `old_v_sized_sessions` (`before-compaction.sql:204-228`, read by `old_ui_spend`) so it no longer queries `quest_snapshots` while keeping `sessions.raw` comparison intact.
    - In `packages/server/test/compaction.test.ts`: update the expected applied migration versions (`compaction.test.ts:313`), stop inserting into `quest_snapshots` when running against post-drop schemas (`compaction.test.ts:157,510,548`), and drop the `old_v_quests` / `old_v_milestones` / `old_v_burndown` comparisons while keeping `storeTree()` idempotency/delta checks (`compaction.test.ts:520-544`), `sessions.raw`, monthly-partition, and refresh assertions intact.
- **Gate landing on production verification & run checks:**
  - Open the implementation PR with a `Maintainer (action): Confirm production quest, milestone, and burndown pages match expectations before landing the irreversible quest_snapshots drop` entry in its `## Waiting` section so `quest pr land --auto` blocks on `maintainer_wait` until the maintainer confirms and picks the PR.
  - Confirm `packages/server/test/volume.test.ts:20-41` (which seeds `quest_snapshots` at `version <= 18` and migrates forward to latest) and the `servePages()` dashboard suites pass cleanly.
  - Run `just check` and `just test`.

## Closes

- [#2874](https://github.com/kixel-ai/quest/issues/2874)
