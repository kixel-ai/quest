# [S] Share ClickHouse harness-to-pool SQL mapping and verify cache-savings rates against prices.ts

## Goal

Eliminate duplicated harness-to-subscription-pool SQL logic between `packages/server/migrations/views/spend.sql` and `packages/server/scripts/subscription-weights.ts` (removing the dangerous `else -> antigravity_claude_gpt` catch-all at `subscription-weights.ts:80-81` ahead of `#3145`), and mechanically verify `ui_prompt_cache` cache-savings rates in `sessions.sql` against `packages/server/src/prices.ts` so adding a model cannot drift silently across files.

Non-goals: enabling Grok in `SUBSCRIPTION_POOLS` or closing `#3145` before Grok quota collection ships, or changing ClickHouse view output schemas.

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ share one explicit harness→pool SQL helper across `spend.sql` and `subscription-weights.ts` and add a mechanical rate-consistency test for `ui_prompt_cache`, keeping `#3145` open in `## Related` until Grok quota collection actually ships and `hourlySql` enables Grok.

- **Single explicit harness→pool SQL expression (`packages/server/src/shared/spend.ts`, `spend.sql`, `subscription-weights.ts`):**
  - Extract an explicit harness→pool SQL helper in `packages/server/src/shared/spend.ts` (next to `spendScale`) that maps `codex`, `claude`, `agy` (split by model), and `grok` explicitly—returning empty/unmapped for unknown harnesses rather than defaulting them into `antigravity_claude_gpt`—while explicitly preserving the intentional null-model `agy` difference (`hourlySql` in `subscription-weights.ts:80` expands unattributed/null-model `agy` cost into both `['gemini', 'antigravity_claude_gpt']` to mark the hour incomplete, whereas `spend.sql:125-127` drops null-model `agy` to an empty pool).
  - Use it in `packages/server/scripts/subscription-weights.ts:74-81` (removing the `else -> antigravity_claude_gpt` catch-all for non-`agy` harnesses while keeping `hourlySql`'s active harness filter matched to `SUBSCRIPTION_POOLS` until `#3145` adds Grok quota) and keep `packages/server/migrations/views/spend.sql:125-134` aligned.
  - Add ClickHouse fixture tests running `v_subscription_cost` over `codex`, `claude`, `agy`, and `grok` sessions, running `hourlySql` over `codex`, `claude`, and `agy` sessions (including an `agy` session with unattributed/null-model cost proving it still marks both Antigravity pools' hours incomplete), and verifying the shared SQL helper maps `grok` cleanly and leaves unknown harnesses out of `antigravity_claude_gpt`.
- **Mechanical check for `ui_prompt_cache` cache-savings rates (`sessions.sql` vs `prices.ts`):**
  - Add a test asserting every model rate hardcoded in `ui_prompt_cache` (`packages/server/migrations/views/sessions.sql:197-198`) matches `input - cacheRead` from `packages/server/src/prices.ts` / `packages/server/assets/prices/` so future model additions cannot drift.
- **Verification:**
  - Run `just gate` (including `server-skew` and `test-server-packages`).

## Related

- [kixel-ai/quest#3145](https://github.com/kixel-ai/quest/issues/3145) - Include Grok spend in the hourly estimator when Grok quota collection ships (remains open until Grok quota collection enables `grok` in `SUBSCRIPTION_POOLS` / `hourlySql`)
- [Pin token-max with Grok Build transcript parsing and verify Quest telemetry](/quest/m1/grok/token-max-pin-and-telemetry.md) - upstream Grok telemetry rollout
