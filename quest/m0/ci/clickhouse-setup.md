# [M] Keep ClickHouse fixture setup inside the server test hook budget

## Goal

Make the first shared ClickHouse setup reliable on macOS while the rest of the gate runs, preserving migration coverage and the existing timeout.

## Plan

- In [the CLI cleanup](https://github.com/kixel-ai/quest/pull/2025), the server suite passed once, then the unchanged setup in `subscription-weights.test.ts` and `backfill.test.ts` exhausted Bun's 60-second hook budget. The migration phases alone took 50.9 and 52.1 seconds. Investigate why [the earlier fix](https://github.com/kixel-ai/quest/pull/1662) no longer suffices.
- Measure startup and migration separately in `packages/server/test/clickhouse.ts`. Identify the expensive statements and remove redundant setup work while keeping tests of the full migration chain. Verify the improvement with the server suite and the normal gate.
