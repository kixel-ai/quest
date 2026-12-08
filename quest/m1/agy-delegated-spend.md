# [M] Capture token spend from delegated and native Antigravity (agy) writer sessions

## Goal

Capture, price, attribute, and ingest token spend for T3-delegated and native Antigravity (`agy`) sessions (covering `quest usage` and `kixel.quest` ingest without double-counting `quest agent --harness agy` runs) so `l-neon-writer` and `xl-neon-writer` arm-B PRs report complete spend instead of `or more` lower bounds.

Non-goals: changing `l-neon-writer` or `xl-neon-writer` cohort assignments, or treating a routing record or model name alone as complete spend.

## Plan

With `l-neon-writer` and `xl-neon-writer` piloting `gemini-4-neon` high on 25% of `L` and `XL` code quests ([kixel-ai/quest#1650](https://github.com/kixel-ai/quest/pull/1650)), Antigravity sessions launched via T3 `delegate_task` or native Antigravity subagents record routing via `quest records route --harness agy` (`ANTIGRAVITY_CONVERSATION_ID`), but write no `agent-agy` usage file and are skipped by `packages/cli/src/usage.ts`'s `parseSessions()` (which filters `token-max` output to `claude` and `codex`). As a result, `quest usage` marks arm-B PRs as lower bounds (`or more`) and ClickHouse cost views miss delegated/native Antigravity spend.

- First inspect what stable session IDs and token-usage fields T3-delegated and native Antigravity (`agy`) sessions expose on disk or via hooks.
- Prefer one unified accounting path via `kixel-ai/token-max` if Antigravity writes local token-bearing transcripts (filing or landing the companion `kixel-ai/token-max` change and bumping `flake.lock`, then accepting `agy` in `packages/cli/src/usage.ts` and adding `agy` session hooks in `packages/cli/src/hooks.ts` for `send.ts` attribution). If Antigravity exposes usage only via hooks/events rather than local transcripts, normalize usage records through an `agy` stop/usage hook instead.
- Deduplicate against `agent-agy` / `advise` untracked records (`packages/cli/src/agent.ts`) so `quest agent start --harness agy` sessions are never double-counted.
- Preserve the lower-bound (`or more`) indicator whenever spend for a routed `agy` session is genuinely missing or unpriced; never mark spend complete from a route record or model name alone.
- Test direct `quest agent --harness agy`, T3-delegated, native child/nested sessions, dedup, and missing-pricing cases.
- Verification: `just check` and `just test` pass, and a real delegated `agy` session's spend reconciles cleanly to its PR in `quest usage`.

## Closes

- [#1655](https://github.com/kixel-ai/quest/issues/1655)
