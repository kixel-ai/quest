# [M] Delete quest usage and quest messages CLI commands

## Goal

Delete the `quest usage` local analytics aggregator (including multi-host `--ssh` scraping and local PR/review/breakage/A-B rollups) and the `quest messages` CLI dump command, extracting the shared `token-max` session parser/attributor and Claude/Codex transcript readers that kept telemetry (`send.ts`, `implementer.ts`, `decisions.ts`, `transcript.ts`) still import, and retargeting open analytics quests and the weekly mistake audit to ClickHouse `quest query`.

Non-goals: removing `quest query`, `packages/server` ClickHouse views, `token-max` session ingestion in `send.ts`, decision telemetry in `decisions.ts`, or ClickHouse transcript uploads in `transcript.ts`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ delete both `quest usage` and `quest messages` (rejected: deleting `quest messages` only; keeping both). Warehouse analytics live in ClickHouse + Grafana + `quest query` (116 LOC), and local spend belongs directly in `token-max`.

- **Extract shared helpers before deleting CLI commands:**
  - Extract the `token-max` session parser (including `agy` sessions from [agy-delegated-spend.md](/quest/m1/agy-delegated-spend.md)) and PR/branch attribution helpers imported by `send.ts` and `implementer.ts` into a focused module (e.g. `packages/cli/src/sessions.ts`).
  - Extract the shared Claude/Codex transcript parsers and timing/skill/answer readers currently imported from `packages/cli/src/messages.ts` by `transcript.ts`, `decisions.ts`, `implementer.ts`, and `send.ts` into a focused module (e.g. `packages/cli/src/transcript-parse.ts`).
- **Delete CLI aggregators and dump commands:**
  - Remove `quest usage` and `quest messages` from `packages/cli/src/main.ts`, delete `packages/cli/src/messages.ts` (788 LOC minus extracted transcript readers) and `packages/cli/src/usage.ts` (2,723 LOC minus extracted session collector), and trim `packages/cli/src/decisions.ts` and `packages/cli/src/posted-reviews.ts` to only what `send.ts` and `review` call.
- **Retarget open quests and weekly audit:**
  - Update [mistake-audit.md](/quest/m1/mistake-audit.md) to drop its `quest usage` and `quest messages` invocations: use `quest query` against ClickHouse (`sessions`, `review_runs`, `v_escaped_bugs`, `decisions`, and `transcripts` for opted-in hosts), and for any non-opted-in typing host read local Claude/Codex JSONL files directly with a one-liner or `jq` instead of maintaining a CLI command.
  - Retarget surviving open quests that still reference `quest usage` ([dispute-rulings.md](/quest/m0/telemetry/dispute-rulings.md), [unasked-decisions.md](/quest/m0/telemetry/unasked-decisions.md), [token-max-targeted-sessions.md](/quest/m0/telemetry/token-max-targeted-sessions.md), [review-cross-host-stalls.md](/quest/m1/review-cross-host-stalls.md), [token-max-agy-pin.md](/quest/m1/token-max-agy-pin.md), [m-writer-effort-readout.md](/quest/m1/m-writer-effort-readout.md), [l-neon-writer-readout.md](/quest/m1/l-neon-writer-readout.md), [xl-neon-writer-readout.md](/quest/m1/xl-neon-writer-readout.md), [tiebreaker-v3-audit.md](/quest/m1/tiebreaker-v3-audit.md)) to ClickHouse `quest query` views and drop local-only `quest usage` deliverables/checks.
- Remove CLI output tests for `quest usage` and `quest messages` (`test/messages.test.ts` CLI dump cases, local-report tests in `test/usage.test.ts`), keeping unit tests for the extracted session collector, transcript parsers, and decision sender.
- Verification: `just check` and `just test` pass.

## Required

- [Count delegated and native Antigravity sessions via token-max](/quest/m1/agy-delegated-spend.md) - finishes the `agy` `token-max` parsing contract before extracting the shared session collector
- [Read posted reviews and writers across repository renames](/quest/m0/telemetry/posted-review-renames.md) - lands active PR work on `posted-reviews.ts` and `writers.ts` before trimming `usage.ts`
