# [M] Delete quest usage and quest messages CLI commands

## Goal

Delete the `quest usage` local analytics aggregator (including multi-host `--ssh` scraping and local PR/review/breakage/A-B rollups) and the `quest messages` CLI dump command, extracting the shared `token-max` session parser/attributor and Claude/Codex transcript readers that kept telemetry (`send.ts`, `implementer.ts`, `decisions.ts`, `transcript.ts`) still import, and retargeting open analytics quests and the weekly mistake audit to ClickHouse `quest query`.

Non-goals: removing `quest query`, `packages/server` ClickHouse views, `token-max` session ingestion in `send.ts`, decision telemetry in `decisions.ts`, or ClickHouse transcript uploads in `transcript.ts`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ delete both `quest usage` and `quest messages` (rejected: deleting `quest messages` only; keeping both). Warehouse analytics live in ClickHouse + Grafana + `quest query` (116 LOC), and local spend belongs directly in `token-max`.

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ fold [#1813](https://github.com/kixel-ai/quest/issues/1813) into this deletion quest rather than adding an `m0` in-process SSH stub; deleting `quest usage --ssh` removes `readRemoteState` (`packages/cli/src/routing.ts:205`, sole production caller `remoteStates()` at `packages/cli/src/usage.ts:2737`), `test/routing-remote.test.ts`, and the flaky SSH usage test (`test/usage.test.ts:1475`, `"counts a deleted checkout using the SSH host's session start"`), while keeping in-process attribution unit tests for any surviving deleted-checkout logic (rejected: an `m0` in-process SSH stub).

Amended 2026-12-12 (maintainer): ✅ preserve the tested Claude/Codex/T3 human-turn provenance classifier (`claudeText`, `readClaudeMessages`, `readCodexMessages` human-turn filtering) in the extracted `packages/cli/src/transcript-parse.ts` module AND add a ClickHouse human-turn view/helper over uploaded `transcripts` for opted-in hosts, instead of replacing `quest messages` with an ad-hoc `jq` one-liner in [mistake-audit.md](/quest/m1/mistake-audit.md) (rejected: keeping a standalone `scripts/` wrapper; relying on raw `jq`, which cannot reliably distinguish typed human turns from harness wrappers, T3 relays, compaction replays, and Codex provenance metadata).

- **Extract shared helpers before deleting CLI commands:**
  - Extract the `token-max` session parser (including `agy` sessions from [agy-delegated-spend.md](/quest/m1/agy-delegated-spend.md)) and PR/branch attribution helpers imported by `send.ts` and `implementer.ts` into a focused module (e.g. `packages/cli/src/sessions.ts`).
  - Extract the shared Claude/Codex transcript parsers, human-turn provenance classifier (`claudeText`, `readClaudeMessages`, `readCodexMessages` provenance filtering), and timing/skill/answer readers currently imported from `packages/cli/src/messages.ts` by `transcript.ts`, `decisions.ts`, `implementer.ts`, and `send.ts` into a focused module (e.g. `packages/cli/src/transcript-parse.ts`), keeping its human-message provenance unit tests intact.
  - Add a ClickHouse human-turn view or helper over `transcripts` (`packages/server/migrations/`) that applies the same provenance rules for opted-in hosts so `mistake-audit.md` can query typed human turns directly via `quest query`.
- **Delete CLI aggregators and dump commands:**
  - Remove `quest usage` and `quest messages` from `packages/cli/src/main.ts`, delete `packages/cli/src/messages.ts` (788 LOC minus extracted transcript/provenance readers) and `packages/cli/src/usage.ts` (2,723 LOC minus extracted session collector), delete `readRemoteState` and `RemoteState` from `packages/cli/src/routing.ts` (no production callers left once `usage.ts` is gone), and trim `packages/cli/src/decisions.ts` and `packages/cli/src/posted-reviews.ts` to only what `send.ts` and `review` call.
- **Retarget open quests and weekly audit:**
  - Update [mistake-audit.md](/quest/m1/mistake-audit.md) to drop its `quest usage` and `quest messages` invocations: use `quest query` against ClickHouse (`sessions`, `review_runs`, `v_escaped_bugs`, `decisions`, and the human-turn `transcripts` view for opted-in hosts), and for any non-opted-in typing host invoke the extracted `packages/cli/src/transcript-parse.ts` provenance classifier via Bun rather than an ad-hoc `jq` one-liner.
  - Retarget surviving open quests that still reference `quest usage` ([dispute-rulings.md](/quest/m0/telemetry/dispute-rulings.md), [token-max-targeted-sessions.md](/quest/m0/telemetry/token-max-targeted-sessions.md), [review-cross-host-stalls.md](/quest/m1/review-cross-host-stalls.md), [token-max-agy-pin.md](/quest/m1/token-max-agy-pin.md), [m-backup-writer-readout.md](/quest/m1/m-backup-writer-readout.md), [tiebreaker-v3-audit.md](/quest/m1/tiebreaker-v3-audit.md)) to ClickHouse `quest query` views and drop local-only `quest usage` deliverables/checks.
- Remove CLI output tests for `quest usage` and `quest messages` (`test/messages.test.ts` CLI dump cases, `test/routing-remote.test.ts`, and local/SSH report tests in `test/usage.test.ts` including the flaky SSH deleted-checkout test at `test/usage.test.ts:1475`), keeping in-process unit tests for the extracted session collector, deleted-checkout attribution logic if still used by surviving callers, transcript parsers, and decision sender. Note that [Fix the remote routing test on Windows](/quest/m0/windows-routing-remote-test.md) touches the same `readRemoteState` SSH stub; if it is still open when `test/routing-remote.test.ts` is deleted, retire it and close [#1700](https://github.com/kixel-ai/quest/issues/1700) in the deletion PR.
- Verification: `just check` and `just test` pass.

## Required

- [Count delegated and native Antigravity sessions via token-max](/quest/m1/agy-delegated-spend.md) - finishes the `agy` `token-max` parsing contract before extracting the shared session collector

## Closes

- [#1813](https://github.com/kixel-ai/quest/issues/1813)

## Related

- [Fix the remote routing test on Windows](/quest/m0/windows-routing-remote-test.md) - touches the same `readRemoteState` SSH stub in `test/routing-remote.test.ts`
