# [M] Delete quest usage and quest messages CLI commands

## Goal

Delete the `quest usage` local analytics aggregator (including multi-host `--ssh` scraping and local PR/review/breakage/A-B rollups) and the `quest messages` transcript dumper (~3,511 LOC across `usage.ts`, `decisions.ts`, and `messages.ts`), extracting only the minimal `token-max` session parser and PR attribution helper that `quest records sender` and `quest implementer` still share.

Non-goals: removing `quest query`, `packages/server` ClickHouse views, `token-max` session ingestion in `send.ts`, or `quest records` decision telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ delete both `quest usage` and `quest messages` (rejected: deleting `quest messages` only; keeping both). Warehouse analytics live in ClickHouse + Grafana + `quest query` (116 LOC), and local spend belongs directly in `token-max`.

- Extract the minimal session collection, `token-max` parsing (including `agy` sessions from [agy-delegated-spend.md](/quest/m1/agy-delegated-spend.md)), and PR/branch attribution helpers currently imported by `send.ts` and `implementer.ts` into a small focused module (e.g. `packages/cli/src/sessions.ts`).
- Delete the `quest usage` and `quest messages` commands from `packages/cli/src/main.ts`, delete `packages/cli/src/messages.ts` (788 LOC), delete the local analytics/SSH/Wilson-interval/legacy-`## Review record` aggregation code from `packages/cli/src/usage.ts` (2,723 LOC), and trim `packages/cli/src/decisions.ts` (508 LOC) and `packages/cli/src/posted-reviews.ts` (407 LOC) to only what `send.ts` / `review` still call.
- Remove tests covering `quest usage` CLI output and `quest messages` (`test/messages.test.ts`, local-report tests in `test/usage.test.ts`), keeping unit tests for the extracted session collector and decision sender.
- Update any remaining references in `assets/` and `README.md` to point at `quest query` or `token-max`.
- Verification: `just check` and `just test` pass.

## Required

- [Count delegated and native Antigravity sessions via token-max](/quest/m1/agy-delegated-spend.md) - finishes the `agy` `token-max` parsing contract before extracting the shared session collector
- [Read posted reviews and writers across repository renames](/quest/m0/telemetry/posted-review-renames.md) - lands active PR work on `posted-reviews.ts` and `writers.ts` before trimming `usage.ts`
