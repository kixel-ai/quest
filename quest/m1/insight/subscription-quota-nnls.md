# [S] Read-only per-model NNLS subscription quota-weight estimator

## Goal

Add a read-only internal server script under `packages/server/scripts/` that queries `/api/query` over hourly buckets and solves non-negative least squares (NNLS) to estimate per-model subscription quota weights inside mixed pools, and integrate it with `quest/m1/model-check.md`.

Non-goals: adding a new subcommand to the public `quest` CLI (aligned with `quest/m1/slim-quest/`), running a background solver daemon on the server, or labeling noisy regression estimates as exact per-PR subscription cost.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1864`): ✅ ship the read-only per-model NNLS quota-weight estimator as an internal script under `packages/server/scripts/` rather than a public `quest` CLI subcommand (rejected: public `quest` CLI subcommand; dropping NNLS).

Implementation (`packages/server/scripts/`, `packages/server/test/`, `quest/m1/model-check.md`):
1. **Read-only NNLS solver script (`packages/server/scripts/subscription-weights.ts`):**
   - Query `/api/query` over hourly buckets joining positive weekly `Δused_percent` from `subscription_quota_samples` (excluding flagged gap/ambiguous windows) against per-model tokens and API-equivalent spend in `sessions` for each mixed pool (such as `gpt-6.3-astra` vs `gpt-6.2-sol`, `claude-opus-5-5` vs `claude-sonnet-5-5`).
   - Solve NNLS per pool to estimate relative quota burn weights and effective subscription cost per model.
   - Report data coverage, residual fit, and explicit warnings for collinear, sparse, or unresolved model weights so thin or correlated estimates are never presented as exact per-PR cost.
2. **Model check integration:**
   - Reference `v_subscription_cost` and `packages/server/scripts/subscription-weights.ts` in `/quest/m1/model-check.md` alongside the existing ClickHouse cost/routing queries.
3. **Verification:**
   - Deterministic unit tests over synthetic mixed-pool hourly fixtures covering: cleanly separable models, collinear/unresolved models (explicitly flagged), and missing/ambiguous windows excluded from the fit.

## Required

- [Ingest subscription quota history and expose pool-level cost views and dashboard panels](/quest/m1/insight/subscription-quota-ingest.md) - provides `subscription_quota_samples` and pool-level cost views

## Closes

- [#1864](https://github.com/kixel-ai/quest/issues/1864)
