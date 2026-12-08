# [S] Fix the intermittent 60s test-server ClickHouse setup timeout

## Goal

Reproduce and fix the intermittent `test-server` failure under `just test` where a suite's `beforeAll` (ClickHouse startup, `migrate()`, or seeding) runs past Bun's 60s hook timeout and is reported as `(fail) (unnamed)`. Non-goals: raising the hook timeout or retrying setup.

## Plan

[kixel-ai/quest#1621](https://github.com/kixel-ai/quest/pull/1621) fixed the culprit lookup race from the same report and made ClickHouse startup and each suite's shared `migrate()` name a slow step: `packages/server/test/clickhouse.ts`'s `phase()` prints `ClickHouse setup: <start|migrate> still running after 20s` with the server's log tail, then the step's total time. Seeding (`populate` in `pages.test.ts`, `admit` in `ui.test.ts` and `webhook.test.ts`) and `schema.test.ts`'s own migrations run outside `phase()`, so a timeout with no phase message points at them; wrap them too if it does. The maintainer chose to land that half first and keep this quest for the timeout ([decision](https://github.com/kixel-ai/quest/pull/1621#issuecomment-7507877535)): ✅ land the culprit fix now (rejected: hold the PR for a Linux session).

- Reproduce on Linux under a gated `just test` beside other work, slowing only the ClickHouse server (such as `taskset` to one core, or a lowered `max_server_memory_usage`, since the same run logged `DB::Exception: Memory limit exceeded` in the dashboard tests), and read which phase the report names.
- Fix that phase's root cause (for example ClickHouse's startup work, migration statement count, or the server's memory ceiling) in `packages/server/test/clickhouse.ts` or the migrations' test path.

## Hosts

- linux - ClickHouse and the `test-server` suite run only there

## Closes

- [#1600](https://github.com/kixel-ai/quest/issues/1600)
