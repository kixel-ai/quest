# [S] Alert on unpriced sessions and fix host telemetry gaps

## Goal

`/api/health` names any model whose recent sessions have no catalog price, and three host telemetry gaps close: Windows `cache_savings`, unexplained `unknown_ms`, and Claude empty polls.

Non-goals: adding or migrating model prices (owned by [Own the model price catalog in Quest](/quest/m1/price-catalog.md)) or deploying subscription quota sampling (owned by host configuration).

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ close visibility blind spots alongside the automation quests, and track Claude empty-poll turns instead of adding a Codex poll breaker after `#2295` cut Codex empty polls by 96% (rejected: a separate empty-poll breaker quest).

Observed 2026-12-22:
- `claude-opus-5-6` logged 1,289 `missing_catalog_rate` sessions and `$0.00` in `v_model_cells`, hiding the most-used model from `spendAnomaly`, `runawaySessions`, and `v_pr_cost`. `gpt-6.2-sol` logged 3,387 incomplete review sessions.
- Windows hosts reported 739 `gate_runs` over 7 days with 0 `cache_savings` rows.
- `timing.unknown_ms` exceeded active plus wait time on macOS (1,401h against 398h active over 7 days) and Linux workstations (1,466h against 379h).
- `empty_poll_turns` and `empty_poll_tokens` record Codex only.

Implementation:
- Add an `unpricedModels` check to `packages/server/src/health.ts` reporting each model with `missing_catalog_rate` sessions in the last 24 hours, with counts.
- Trace why Windows emits no `cache_savings` (`packages/cli/src/host-logs.ts`, `task-cache.ts`) and fix it with a Windows-safe test.
- Find what `unknown_ms` holds on macOS and Linux (missing turn boundaries or unpaired hooks in `packages/cli/src/send.ts`, `transcript-parse.ts`) and attribute it.
- Parse Claude Code empty polls into the existing `empty_poll_*` fields.

## Related

- [Fail tests when a routed model has no catalog price](/quest/m0/pricing-coverage-gate.md) - stops an unpriced ladder before it merges
- [Own the model price catalog in Quest](/quest/m1/price-catalog.md) - moves the price catalog from `token-max` into Quest
- [Rerun the unmatched review spend audit after cross-check relabeling](/quest/m1/spend-tail-and-unmatched-reviews.md) - tracks remaining unmatched review spend
