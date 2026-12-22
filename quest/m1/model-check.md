# [M] Model check

## Goal

Each milestone, audit `quest`'s built-in model tables (`packages/cli/src/models.ts`) against live ClickHouse outcomes and each vendor's newest models, bump stale model IDs (without requiring a decision when staying in the same vendor tier), propose any ladder/effort/cohort adjustments to the maintainer with evidence, and confirm `just review-sandbox` passes on any bumped or newly added CLI.

## Plan

Pruned 2026-12-10 (`/quest-plan` backlog audit; earlier November/early-December frozen trials and baselines stay in git history and the [routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md)).

Current ladders in `packages/cli/src/models.ts` (2026-12-21):

- **Writers** start with Opus 5.6 (`XS` low, `S`/`M` medium, `L` high, `XL` xhigh). Astra 6.3 and Neon cover outages and quota limits. M/L/XL run 75/25 Opus 5.6 vs Astra control cohorts (`m-opus-astra`, `l-opus-astra`, `xl-opus-astra`); XS and S run 100% Opus 5.6.
- **Reviews** draw one rung down on 25% of PRs. Astra runs low for XS/S, medium for M/L and high for XL, with 25% of S/L/XL retaining the next higher effort. Opus 5.6 runs medium for XS/S and high for M–XL. Neon backs up either seat at medium.
- **Advice** runs Neon then Opus 5.6 at medium for XS/S and high for M–XL. Ruling-only disputes use medium effort on 75% of M–XL PRs.

What to check each milestone:

1. **Routing & cohort audit (`quest query` / Quest Models):**
   - Pull per-cell writer and reviewer outcomes since the last run from time-filtered ClickHouse views (`v_sessions`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs`), computing **subscription-effective cost** on $200/mo plans by dividing per-model API list-price cost by `v_subscription_multipliers` alongside raw API cost (`v_pr_cost`), first-round findings/PR, review rounds, hand-backs, fall-throughs/outages, and mature 7- and 28-day `## Caused by` escapes (`v_escaped_bugs`). Use the dashboard's Models reports (`models`: `sub_spend_usd` from `ui_models`; `reviewers`: `sub_spend_usd`, `sub_per_pr_usd`, `sub_per_fix_usd` derived from `ui_reviewer_pulls.sub_cost`) for lifetime context only (neither view is time-filtered). Refresh `v_subscription_multipliers` against [mypriors.com/subsidies](https://mypriors.com/subsidies) whenever a vendor changes $200 plan quotas or releases a new model (in particular once GPT-6.3 Astra's preliminary `45.94x` and Gemini 4 Neon's preliminary `48.04x` measurements mature). Attribute every run by the model and effort that actually ran (`#1014`), keep thin cells visible and marked thin, and plot subscription cost vs quality as Mermaid quadrant charts + backing tables in the PR body (dropping retired `advisor-2026-11` and retired Pullfrog/`online` rows).
   - Check those multipliers against measured quota burn: `v_subscription_cost` gives each pool's daily weekly burn, seat $, and API $, and `bun packages/server/scripts/subscription-weights.ts [--days 28]` (read-only through `/api/query`, `QUEST_INGEST_URL` plus `QUEST_QUERY_TOKEN`) fits per-model quota weights inside mixed pools by NNLS over hourly buckets, printing each model's measured multiplier beside the published one. Cite only models without `sparse`, `collinear`, or `pinned` warnings in a pool without `thin`, as evidence for a pool-level multiplier refresh, never as exact per-PR cost.
   - Review status of active cohorts and cross-link their dedicated readout quests (`tiebreaker-v3-audit`, `experiments/claude-review-readout`).
   - Any proposal to relax or remove a gate needs a preregistered minimum sample size and confidence bounds per decision category, plus maintainer sign-off before changing the gate. Use `quest query` over `decisions` and `v_landed`, left-joining `v_escaped_bugs`, to compute the lower bound on maintainer agreement and the upper bound on 7-day escapes, counting each PR once after seven days and including only decisions made by landing in that escape calculation ([Maintainer decision](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)).
   - Recommend any order, harness, or effort change as a maintainer decision in the PR; never change policy unasked.
2. **Vendor model pins & cloud provider IDs (`packages/cli/src/models.ts`):**
   - Compare pinned IDs (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) against each vendor's newest models of the same tier; bump stale IDs directly (no decision needed) and verify both CLIs accept the IDs and efforts (still refusing `max`).
   - Verify Claude pins map cleanly to Bedrock, Vertex, and Foundry `provider_ids` (file a follow-up issue if any provider lacks the new ID).
   - Refresh external benchmark rows (only suites with stated effort and cost/task) if comparing a new model generation against the PR frontier.
3. **Sandbox check:**
   - `just review-sandbox` is ready for weekly and CLI-upgrade host timers, whose deployment is tracked in [host configuration](https://github.com/kixel-ai/dotfiles/issues/758). It does not cover Claude until [its checks pass](/quest/m1/review-sandbox-schedule.md). Run `just review-sandbox` through `quest gate` here whenever bumping a pinned model ID or checking a new CLI (rechecking [openai/codex#49333](https://github.com/openai/codex/issues/49333), print-mode `statusLine`, and Codex worktree hooks).
4. **Recurrence:**
   - The PR that finishes this run creates the next milestone's run carrying forward updated pins, tallies, and check-first notes.

## Role

- advice

## Required

- [m0: urgent breakage](/quest/m0/README.md) - m0 completes first

## Related

- [Read out M backup writer pilot](/quest/m1/m-backup-writer-readout.md) - M writer A/B readout
- [Pass review-sandbox's Claude checks](/quest/m1/review-sandbox-schedule.md) - Claude's sandbox checks cannot run yet
