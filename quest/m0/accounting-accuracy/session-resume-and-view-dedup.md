# [M] Preserve Claude resume metadata in v_sessions and fix ClickHouse cost and review views

## Goal

Keep routing and experiment metadata intact when `v_sessions` collapses resumed Claude Code snapshots, route every analytical view through `v_sessions` to stop cumulative double-counting, attribute full reviewer sub-agent trees and per-model subscription costs in `ui_reviewer_pulls`, cover `agy` and Claude 5 models in `ui_prompt_cache`, and prevent multi-harness first-round and multi-writer culprit inflation.

Non-goals: request-time `dated.json` pricing in `token-max` (tracked upstream in [kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520)) or changing session-upload wire formats.

## Plan

Plain views under `packages/server/migrations/views/` are replaced idempotently by `migrate()` on server start, so no numbered schema migration is required unless a table column changes.

- **Carry forward routing/experiment metadata and fix collapse rules in `v_sessions` (`packages/server/migrations/views/sessions.sql`)**:
  - When Claude Code resumes a session under a new session ID (`S2`), `readRouting`/`readRole` (`packages/cli/src/review/routing.ts`) return `null`, so `S2` uploads without `size`, `model`, `effort`, `arm`, `cohort`, or `experiments`. Carry forward non-null `size`, `model`, `effort`, `arm`, `cohort`, merged `experiments` (`minMap` by `(start, session, arm)`), and non-`unknown` `rules_version` across collapsed snapshots alongside `known_role`.
  - Fix the `unrelated` predicate (`min(cost) = max(cost) OR argMax(cost, end) < max(cost)`) so zero-delta resumed turns (empty-poll, unpriced, or failed) and downward catalog repricings still collapse instead of double-counting the full cumulative transcript; check `min(end) = max(end)` and monotonic token totals rather than catalog-sensitive cost equality.
  - Project `raw`, `timing`, and `idle_ms` from `v_sessions` so downstream views never need to bypass it.
- **Move all 7 bypassing views onto `v_sessions`**:
  - Rewrite `ui_prompt_cache` (`sessions.sql`), `v_model_durations` (`sessions.sql`), `ui_writer_pulls` (`models.sql`), `v_pr_benchmark` (`pulls.sql`), `ui_pr_lifecycle` (`pulls.sql`), `ui_pr_timeline` (`pulls.sql`, both its session event rows and its `host_gate_runs` join), and `ui_rules_deltas` (`models.sql`) to read `v_sessions` (or `v_priced_sessions`) instead of `sessions FINAL`.
  - In `ui_rules_deltas`, break ties deterministically by `(start, end, session)` instead of `argMax(build(rules_version), start)` so resumed snapshots sharing `start` never pick nondeterministically.
- **Fix reviewer sub-agent trees, subscription cost, and shadow denominators in `ui_reviewer_pulls` (`packages/server/migrations/views/reviews.sql`)**:
  - Resolve multi-level review sub-agent descendants (bounded ancestor hops over `v_priced_sessions` with `role = 'reviewing'`) so depth-2+ sub-agents spawned by `/code-review` attribute to their reviewing round's root session rather than dropping.
  - Compute `sub_cost` per `models[]` tuple using each model's own multiplier in `v_subscription_multipliers` (matching `ui_spend` and `routing.ts`'s `advising` CTE) instead of dividing combined parent + sub-agent USD cost by `multipliers[r.model]` alone.
  - Filter `WHERE seat != 'shadow'` inside the `rounds` CTE before computing `session_rounds`, `repository_rounds`, and `pull_rounds` so shadow rounds do not silently drop a fraction of session/child cost.
- **Complete `ui_prompt_cache` rate maps (`packages/server/migrations/views/sessions.sql`)**:
  - Add an `agy` cache-read savings map (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.6-flash`) and missing Claude 5 models (`claude-opus-5`, `claude-sonnet-5`, `claude-fable-5`, `claude-fable-5-1`), plus a test asserting every active model in `packages/cli/src/review/models.ts` and `v_subscription_multipliers` is priced in `ui_prompt_cache`.
- **Fix first-round and multi-writer inflation (`packages/server/migrations/views/models.sql`, `packages/server/migrations/views/breakages.sql`)**:
  - In `v_model_cells` and `ui_writer_pulls`, compute `first_round_findings` by grouping per `(id, unresolved, number, r.seat)` (dropping `r.harness` from the group key) and selecting the earliest round by `(if(s.session = '', r.named_at, s.start), r.round, r.session)` instead of summing every restarted `round = 1` or summing both harnesses after a fallback.
  - In `ui_culprits` (`breakages.sql`), attribute each landed PR to its single primary writer model (matching `ui_writer_pulls`'s max-spend writer) so PRs touched by two writer models are not duplicated in `merged` and `culprit_count`.
- **Verification**: add ClickHouse view tests in `packages/server/test/` covering resumed Claude sessions (metadata preservation, zero-delta resume dedup, and non-duplication across all 7 views), depth-2 review sub-agents with mixed-model multipliers, `agy` cache savings, multi-harness first rounds, and multi-writer `ui_culprits`; run `just check` and `just test`.

## Related

- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - later drops `risk_tier` and `risk_reason` from `ui_culprits` and `ui_pr_benchmark`
- [Enforce writer A/B ITT attribution and fix routing dashboard bias](/quest/m0/accounting-accuracy/experiment-itt-and-dashboard-bias.md) - reads `v_sessions`, `ui_writer_pulls`, and `ui_reviewer_pulls`
- [Fix cross-host review finding settlement and v_finding_outcomes erasure](/quest/m0/accounting-accuracy/cross-host-finding-settlement.md) - also edits `packages/server/migrations/views/reviews.sql`
