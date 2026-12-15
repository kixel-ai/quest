# [M] Model check

## Goal

Each milestone, audit `quest`'s built-in model tables (`packages/cli/src/models.ts`) against live ClickHouse outcomes and each vendor's newest models, bump stale model IDs (without requiring a decision when staying in the same vendor tier), propose any ladder/effort/cohort adjustments to the maintainer with evidence, and confirm `just review-sandbox` passes on any bumped or newly added CLI.

## Plan

Pruned 2026-12-10 (`/quest-plan` backlog audit; earlier November/early-December frozen trials and baselines stay in git history and the [routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md)).

Current ladders in `packages/cli/src/models.ts` (as of 2026-12-15, calibrated for $200/mo subscriptions):

- **`WRITERS`:** `XS`: Astra 6.3 med → Opus 5.5 med → Neon med; `S`: Astra 6.3 med → Opus 5.5 med → Neon med; `M`: Astra 6.3 med → Opus 5.5 high → Neon high; `L`: Astra 6.3 high → Opus 5.5 xhigh → Neon high; `XL`: Astra 6.3 xhigh → Opus 5.5 xhigh → Neon high. **Active 75/25 writer pilots (`COHORTS`):** `xs-astra-low` (B: Astra 6.3 low), `s-neon-writer` (B: Neon med), `m-neon-writer` (B: Neon high), `l-astra-medium` (B: Astra 6.3 med), `xl-astra-high` (B: Astra 6.3 high).
- **`REVIEWS` (`XS`–`XL`, 2 cross-family seats, Neon backup 3rd, `±1` `reviewShift` exploration):** `XS`: Astra 6.3 low + Opus med (fallback Neon med); `S`: Astra 6.3 med + Opus med (fallback Neon med); `M`: Astra 6.3 med + Opus high (fallback Neon high); `L`: Astra 6.3 high + Opus high (fallback Neon high); `XL`: Astra 6.3 xhigh + Opus xhigh (fallback Neon high).
- **`ADVICE`** (also the review tiebreaker): Neon → Astra 6.3 (`XS`/`S`: Neon med, Astra high; `M`-`XL`: Neon high, Astra xhigh). **`PLAN_ADVICE_SHARE`:** `M`/`L`/`XL` 75% (expanded `M` from 25% → 75% on 2026-12-13).

What to check each milestone:

1. **Routing & cohort audit (`quest query` / Quest Models):**
   - Pull per-cell writer and reviewer outcomes since the last run from time-filtered ClickHouse views (`v_sessions`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs`), computing **subscription-effective cost** on $200/mo plans by dividing per-model API list-price cost by `v_subscription_multipliers` alongside raw API cost (`v_pr_cost`), first-round findings/PR, review rounds, hand-backs, fall-throughs/outages, and mature 7- and 28-day `## Caused by` escapes (`v_escaped_bugs`). Use the dashboard's Models reports (`models`: `sub_spend_usd` from `ui_models`; `reviewers`: `sub_spend_usd`, `sub_per_pr_usd`, `sub_per_fix_usd` derived from `ui_reviewer_pulls.sub_cost`) for lifetime context only (neither view is time-filtered). Refresh `v_subscription_multipliers` against [mypriors.com/subsidies](https://mypriors.com/subsidies) whenever a vendor changes $200 plan quotas or releases a new model (in particular once GPT-6.3 Astra's preliminary `45.94x` and Gemini 4 Neon's preliminary `48.04x` measurements mature). Attribute every run by the model and effort that actually ran (`#1014`), keep thin cells visible and marked thin, and plot subscription cost vs quality as Mermaid quadrant charts + backing tables in the PR body (dropping retired `advisor-2026-11` and retired Pullfrog/`online` rows).
   - Check those multipliers against measured quota burn: `v_subscription_cost` gives each pool's daily weekly burn, seat $, and API $, and `bun packages/server/scripts/subscription-weights.ts [--days 28]` (read-only through `/api/query`, `QUEST_INGEST_URL` plus `QUEST_QUERY_TOKEN`) fits per-model quota weights inside mixed pools by NNLS over hourly buckets, printing each model's measured multiplier beside the published one. Cite only models without `sparse`, `collinear`, or `pinned` warnings in a pool without `thin`, as evidence for a pool-level multiplier refresh, never as exact per-PR cost.
   - Review status of active cohorts and cross-link their dedicated readout quests (`plan-advice`, `tiebreaker-v3-audit`, `adversarial-breaker/readout`).
   - Any proposal to relax or remove a gate needs a preregistered minimum sample size and confidence bounds per decision category, plus maintainer sign-off before changing the gate. Use `quest query` over `decisions` and `v_landed`, left-joining `v_escaped_bugs`, to compute the lower bound on maintainer agreement and the upper bound on 7-day escapes, counting each PR once after seven days and including only decisions made by landing in that escape calculation ([Maintainer decision](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)).
   - Recommend any order, harness, or effort change as a maintainer decision in the PR; never change policy unasked.
2. **Vendor model pins & cloud provider IDs (`packages/cli/src/models.ts`):**
   - Compare pinned IDs (`claude-opus-5-5`, `gpt-6.3-astra`, `gemini-4-neon`) against each vendor's newest models of the same tier; bump stale IDs directly (no decision needed) and verify both CLIs accept the IDs and efforts (still refusing `max`).
   - Verify Claude pins map cleanly to Bedrock, Vertex, and Foundry `provider_ids` (file a follow-up issue if any provider lacks the new ID).
   - Refresh external benchmark rows (only suites with stated effort and cost/task) if comparing a new model generation against the PR frontier.
3. **Sandbox check:**
   - Routine weekly/upgrade `just review-sandbox` runs are owned by [review-sandbox-schedule.md](/quest/m1/review-sandbox-schedule.md). Run `just review-sandbox` through `quest gate` here whenever bumping a pinned model ID or checking a new CLI (rechecking [openai/codex#49333](https://github.com/openai/codex/issues/49333), print-mode `statusLine`, and Codex worktree hooks).
4. **Recurrence:**
   - The PR that finishes this run creates the next milestone's run carrying forward updated pins, tallies, and check-first notes.

## Role

- advice

## Required

- [m0: urgent breakage](/quest/m0/README.md) - m0 completes first

## Related

- [Read out M backup writer pilot](/quest/m1/m-backup-writer-readout.md) - M writer A/B readout
- [Read out pre-start quest advice A/B](/quest/m1/plan-advice-readout.md) - pre-start advice A/B readout
- [Prepare review-sandbox for scheduled weekly and CLI-upgrade runs](/quest/m1/review-sandbox-schedule.md) - owns recurring `just review-sandbox` host timers
