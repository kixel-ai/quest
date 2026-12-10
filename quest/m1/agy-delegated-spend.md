# [M] Capture token spend from delegated and native Antigravity (agy) writer sessions

## Goal

Consume Antigravity (`agy`) session records from `token-max sessions` in `quest usage` and `quest send` (adding `agy` session attribution hooks and deduplicating against `agent-agy` / `advise` untracked records) so that once `token-max sessions` emits priced `agy` records, T3-delegated and native Antigravity sessions are attributed and counted for `l-neon-writer` and `xl-neon-writer` arm-B PRs. Live complete spend (no `or more` lower bound) is verified by [token-max-agy-pin.md](/quest/m1/token-max-agy-pin.md).

Non-goals: changing `l-neon-writer` or `xl-neon-writer` cohort assignments, building a separate Antigravity hook-only usage parser (local `transcript.jsonl` files already record `model`, `input_tokens`, `cache_read_tokens`, and `output_tokens` per `PLANNER_RESPONSE` step, so `token-max` is the single accounting path), or treating a routing record or model name alone as complete spend.

## Plan

With `l-neon-writer` and `xl-neon-writer` piloting `gemini-4-neon` high on 25% of `L` and `XL` code quests ([kixel-ai/quest#1650](https://github.com/kixel-ai/quest/pull/1650)), Antigravity sessions launched via T3 `delegate_task` or native Antigravity subagents record routing via `quest records route --harness agy` (`ANTIGRAVITY_CONVERSATION_ID`), but write no `agent-agy` usage file and are dropped by `packages/cli/src/usage.ts`'s `parseSessions()` (which filters `token-max` output to `claude` and `codex`). As a result, `quest usage` marks arm-B PRs as lower bounds (`or more`) and ClickHouse cost views miss delegated/native Antigravity spend.

Antigravity writes local JSONL transcripts per conversation (`<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`) with per-step `model`, `input_tokens`, `cache_read_tokens`, and `output_tokens`. Upstream `kixel-ai/token-max` transcript support is tracked in [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) and pinned via [token-max-agy-pin.md](/quest/m1/token-max-agy-pin.md).

- Accept `harness === "agy"` records from `token-max sessions` in `packages/cli/src/usage.ts` (`parseSessions()`), keyed by conversation ID (`ANTIGRAVITY_CONVERSATION_ID`).
- Wire `agy` session attribution hooks in `packages/cli/src/hooks.ts` (or session discovery in `send.ts`) so delegated and native `agy` sessions reconcile cleanly to their repository, branch, quest, and PRs.
- Deduplicate `token-max` `agy` sessions against `agent-agy` / `advise` untracked records (`packages/cli/src/agent.ts`) so `quest agent start --harness agy` runs are never double-counted.
- Preserve the lower-bound (`or more`) indicator whenever spend for a routed `agy` session is genuinely missing or unpriced (`complete: false`); never mark spend complete from a route record or model name alone.
- Test direct `quest agent --harness agy`, T3-delegated, native child/nested sessions, dedup, and missing-pricing cases.
- Shape the `agy` fixtures on the record format [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) specifies (or its open PR); where it is unsettled, mirror `token-max sessions`' `claude`/`codex` records with `harness: "agy"` and the `ANTIGRAVITY_CONVERSATION_ID` value as the session ID, and name the assumed fields in the PR.
- Verification: `just check` and `just test` pass against those fixtures.

Decided 2026-12-08 (maintainer, `/quest-run`): [token-max-agy-pin.md](/quest/m1/token-max-agy-pin.md) no longer gates this quest, so the quest-side parsing, hooks, and dedup land now against fixtures while [kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) is open; the pin quest now Requires this one and owns the live check and [#1655](https://github.com/kixel-ai/quest/issues/1655) (rejected: keep waiting on the pin).

## Related

- [Bump token-max for Antigravity (agy) transcript support](/quest/m1/token-max-agy-pin.md) - provides priced `agy` records from `token-max sessions`, verifies live spend, and closes [#1655](https://github.com/kixel-ai/quest/issues/1655)
