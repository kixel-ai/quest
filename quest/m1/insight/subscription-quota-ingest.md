# [M] Ingest subscription quota history and expose pool-level cost views and dashboard panels

## Goal

Add `POST /ingest/subscription-quota` to `packages/core` and `packages/server`, store unconditional 5-minute subscription quota snapshots and plan prices in ClickHouse, and expose pool-level utilization, capacity/realized subscription `$`, and realized `API $ per $1` SQL views and dashboard panels on `kixel.quest`.

Non-goals: polling provider quota APIs or storing OAuth credentials in `quest`, replacing `token-max` API list-price tracking, adding per-account attribution to the `sessions` table, or building the per-model NNLS estimator (tracked in `/quest/m1/insight/subscription-quota-nnls.md`).

## Plan

Settled across `kixel-ai/dotfiles#976` and 2026-12-12 `/quest-import` of `#1864`:
- ✅ Store unconditional 5-minute snapshots (no client-side deduplication or local spool required) in ClickHouse via `POST /ingest/subscription-quota` before `kixel-ai/dotfiles`'s sender starts posting.
- ✅ Include both subscription `provider` (`codex`, `claude`, `antigravity`) and `pool` (`codex`, `claude`, `gemini`, `antigravity_claude_gpt`) alongside opaque `account`, counting `monthly_usd` once per `(provider, account)` subscription so shared Antigravity seats (`gemini` + `antigravity_claude_gpt`) are never double-counted.
- ✅ Join pool burn against `sessions` API-equivalent spend at the pool/provider aggregate level (`codex` -> `harness='codex'`, `claude` -> `harness='claude'`, `gemini` / `antigravity_claude_gpt` -> `harness='agy'` split by model family), since `sessions` has no `account` column.

Implementation (`packages/core`, `packages/server`):
1. **Shared wire schema & ingest endpoint (`POST /ingest/subscription-quota`):**
   - Define the batch payload schema in `packages/core`: `at` (UTC timestamp), `provider`, `pool`, `account` (opaque label), `window` (`five_hour`, `seven_day`, `fable`), `used_percent` (non-negative float, may exceed 100), nullable `resets_at`, nullable `monthly_usd`, nullable `share_of_weekly`, and optional reset/refund event metadata (such as `grant_claim: { grant, result, at }`).
   - Authenticate with existing `QUEST_INGEST_TOKEN_*` with bounded body size, recording sample-source `person`/`host` separately from the cross-host stable seat key `(provider, account)`.
2. **ClickHouse table & query-time deduplication:**
   - Add a ClickHouse migration (`subscription_quota_samples`) keyed so retries, backfills, and multi-host observations of the same seat are idempotent; deduplicate retries and multi-host samples at query time rather than relying on background merges.
3. **Accounting plain SQL views (`v_subscription_quota`, `v_subscription_cost`):**
   - Define `v_subscription_quota` and `v_subscription_cost` as plain ClickHouse `VIEW`s (not insert-triggered `ui_*` `MATERIALIZED VIEW`s, which cannot compute query-time deduplication or cross-row `Δused_percent`).
   - Keep `five_hour` and scoped sub-windows out of weekly burn totals; compute positive `Δused_percent` per `(provider, pool, account, window)` across weekly resets and mid-week Fable refunds/grant claims, flagging missing intervals or ambiguous boundaries instead of inventing usage.
   - Separate full-capacity subscription `$` (`(Δweekly% / 100) * (monthly_usd / 4.33)`) from prorated realized seat spend (counting `monthly_usd` once per `(provider, account)`), keep unknown prices `NULL`, and join against `sessions` API spend to expose realized `API $ per $1` per pool.
4. **Dashboard panels and verification (`packages/server/dashboards/`, `packages/server/test/`):**
   - Connect Overview and Performance → Plans to current capacity, limiting window, next reset and account availability. Show pool history and coverage on Spend. Expire stale samples and keep GitHub rate limits separate. This feed stays independent of the opt-in host metrics daemon.
   - Test with synthetic prices and scoped test credentials (per `#1504`): a shared seat observed by two hosts, duplicate retries, a mid-window Fable refund/grant claim, a mid-month tier price change, missing intervals, and unknown prices. Verify `server-skew` passes; production server deploy and rollout order before enabling the sender are handed off to `kixel-ai/dotfiles` (tracked in `kixel-ai/dotfiles#976`).

## Related

- [#1864](https://github.com/kixel-ai/quest/issues/1864) - closed by `/quest/m1/insight/subscription-quota-nnls.md`
- [Read-only per-model NNLS subscription quota-weight estimator](/quest/m1/insight/subscription-quota-nnls.md) - builds on these tables and views
