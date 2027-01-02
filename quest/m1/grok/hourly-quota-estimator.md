# [S] Include Grok spend in the hourly quota estimator

## Goal

Admit `grok` in `SUBSCRIPTION_POOLS` (`POST /ingest/subscription-quota`) and `hourlySql` (`packages/server/scripts/subscription-weights.ts`) once Grok/X Ultra quota collection ships, proving identical settled-hour Grok burn and API spend accounting across `v_subscription_cost` and `subscription-weights.ts` while keeping Grok isolated from Antigravity pools.

Non-goals: building the external Grok quota poller/sender, extracting the shared harness-to-pool SQL helper (covered by `/quest/m1/unify-clickhouse-harness-pool-mapping.md`), or revising `v_subscription_multipliers` before measured hourly data arrives.

## Plan

Decided 2027-01-02 (orchestrator, `/quest-import` triage): ✅ keep Grok admission in `SUBSCRIPTION_POOLS` and `hourlySql` as a gated `m1` quest under `quest/m1/grok/` until Grok quota collection defines the live `provider`/`pool`/`window` contract (rejected: admitting `grok` immediately before quota window semantics exist; folding into `/quest/m1/unify-clickhouse-harness-pool-mapping.md`, which would block unblocked SQL deduplication on an external wait; closing `#3145` as unready when `quest/m1/grok/` tracks upstream-blocked Grok telemetry quests via `## Waiting`).

- **Schema and ingest contract (`packages/core/src/subscription-quota.ts`, `packages/server/src/endpoints/subscription-quota.ts`):**
  - Add `grok: ["grok"]` to `SUBSCRIPTION_POOLS` (`packages/core/src/subscription-quota.ts:23-27`) and verify `QUOTA_WINDOWS` (`five_hour`, `seven_day`, `fable`) covers the window(s) Grok quota collection reports (extending `QUOTA_WINDOWS` and the `v_subscription_quota` / `hourlySql` window filter only if Grok reports a distinct window name).
  - Follow `server-skew` expand-contract: deploy the `packages/server` update accepting `grok` quota samples before any external sender posts `provider: "grok"` payloads, and verify `server-skew` passes.
- **Hourly estimator (`packages/server/scripts/subscription-weights.ts`, `packages/server/src/shared/spend.ts`):**
  - Derive `hourlySql`'s active harness filter (`packages/server/scripts/subscription-weights.ts:74`) from the admitted subscription pools (including `'grok'`) and use the shared explicit harness→pool SQL helper in `packages/server/src/shared/spend.ts` (from `/quest/m1/unify-clickhouse-harness-pool-mapping.md`) so `grok` maps to `['grok']` and unknown harnesses never fall into `antigravity_claude_gpt`.
  - Keep `hourlySql` aligned with `v_subscription_cost` (`packages/server/migrations/views/spend.sql:125-134`) on session cost scaling (`spendScale`) and unattributed-model completeness.
- **Shared ClickHouse fixture tests (`packages/server/test/subscription-weights.test.ts`):**
  - Add a settled-hour ClickHouse fixture test exercising both `v_subscription_cost` and `report()`/`hourlySql()` with the `$2` `grok-5-beta` session on harness `grok` and two `seven_day` readings (`0% -> 1%`, 5 minutes apart, `$200` monthly seat), alongside concurrent Antigravity (`agy`) sessions and readings, asserting:
    - `v_subscription_cost` and `report()`/`hourlySql()` report identical Grok API spend (`$2`) and expected weekly-capacity burn (`~$0.46189`) with `grok-5-beta` attributed to the `grok` pool;
    - Grok spend and burn remain completely isolated from `gemini` and `antigravity_claude_gpt`;
    - Gap-spanned, unpriced, incomplete (unnamed-model), and duplicate/out-of-order Grok readings obey the same exclusion rules as `claude` and `codex`.
- **Verification:**
  - Run `just fast` and `just gate` (including `server-skew` and `test-server-packages`).

## Required

- [Share ClickHouse harness-to-pool SQL mapping and verify cache-savings rates against prices.ts](/quest/m1/unify-clickhouse-harness-pool-mapping.md) - extracts the shared explicit harness-to-pool SQL helper and removes the `else -> antigravity_claude_gpt` catch-all
- [Bump token-max pin and wire Grok session telemetry](/quest/m1/grok/token-max-pin-and-telemetry.md) - supplies live `grok` session telemetry to `v_priced_sessions`

## Waiting

- xAI / Grok quota polling: external Grok / X Ultra subscription quota collection ships with a concrete `provider`/`pool`/`window` shape before widening `POST /ingest/subscription-quota`; verify that the external poller emits live Grok/X Ultra window percentages and reset timestamps ready to post to `/ingest/subscription-quota`.

## Closes

- [kixel-ai/quest#3145](https://github.com/kixel-ai/quest/issues/3145) - Include Grok spend in the hourly estimator when Grok quota collection ships
