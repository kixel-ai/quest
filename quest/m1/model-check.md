# [M] Model check

## Goal

Each month, audit `quest`'s built-in model tables (`packages/cli/src/review/models.ts`) against live ClickHouse outcomes and each vendor's newest models, bump stale model IDs (without requiring a decision when staying in the same vendor tier), propose any ladder/effort/cohort adjustments to the maintainer with evidence, and confirm `just review-sandbox` passes on any bumped or newly added CLI. This audit recurs indefinitely while Quest maintains built-in model ladders.

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ drop `## Required: /quest/m0/README.md` (which deadlocked this check since 2026-11-09's [#584](https://github.com/kixel-ai/quest/pull/584) while `m0` continuously refills with breakage and externally gated CI quests, even though `m1` already ranks behind ready `m0` quests) so the overdue audit runs now (noting the Dec 27–28 cohorts are still immature), and switch recurrence to a monthly `## Scheduled` cadence (rejected: deferring to `2027-01-08`; keeping `## Required: /quest/m0/README.md`).

Pruned 2026-12-10 (`/quest-plan` backlog audit; earlier November/early-December frozen trials and baselines stay in git history and the [routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md)).

Current built-in ladders in `packages/cli/src/review/models.ts` (2026-12-28), which a host may replace in its [`models.json`](/docs/routing.md#configure-a-hosts-models):

- **Writers** lead with Opus 5.6 (`XS` low, `S`/`M` medium, `L`/`XL` high), then Astra 6.3 (`XS`–`M` medium, `L`/`XL` high) and Neon for outages and quota limits. The 75/25 `s-astra-high-opus-base` through `xl-astra-high-opus-base` split starts `S`–`XL` code quests on Astra high, or a quarter of them on Opus 5.6 (`S`/`M` medium, `L`/`XL` high); iterates run the iterate size's writer ladder (Opus 5.6 first) while keeping the cohort for attribution.
- **Advice** (`## Role: advice` quests and second opinions) runs Antigravity Neon first, then Opus 5.6 (`medium` for `XS`/`S`, `high` for `M`–`XL`), never Codex/Astra.
- **Reviews** run Opus 5.6 medium alone for XS/S, with Astra medium as its fallback and the second seat on guarded PRs (Neon third across all sizes). M and up seat Opus 5.6 high first and Astra second (`M`/`L` medium, `XL` high), with Neon as backup; later rounds of an unguarded writer PR skip Astra until a new file enters the diff. `review-opus-medium` runs Opus 5.6 `medium` on a quarter of unguarded writer `M`–`XL` code PRs. An unguarded PR that changes only `quest/` or non-instruction `*.md` files seats Opus alone at its level's effort, with Astra as its fallback.

What to check each run:

1. **Routing & cohort audit (`quest query` / Quest Models):**
   - Pull per-cell writer and reviewer outcomes since the last run from time-filtered ClickHouse views (`v_sessions`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs`), computing **subscription-effective cost** on $200/mo plans by dividing per-model API list-price cost by `v_subscription_multipliers` alongside raw API cost (`v_pr_cost`), first-round findings/PR, review rounds, fall-throughs/outages, and mature 7- and 28-day `## Caused by` escapes (`v_escaped_bugs`). Use the dashboard's Models reports (`models`: `sub_spend_usd` from `ui_models`; `reviewers`: `sub_spend_usd`, `sub_per_pr_usd`, `sub_per_fix_usd` derived from `ui_reviewer_pulls.sub_cost`) for lifetime context only (neither view is time-filtered). Refresh `v_subscription_multipliers` against [mypriors.com/subsidies](https://mypriors.com/subsidies) whenever a vendor changes $200 plan quotas or releases a new model (in particular once GPT-6.3 Astra's preliminary `45.94x` and Gemini 4 Neon's preliminary `48.04x` measurements mature). Attribute every run by the model and effort that actually ran (`#1014`), keep thin cells visible and marked thin, and plot subscription cost vs quality as Mermaid quadrant charts + backing tables in the PR body (dropping retired `advisor-2026-11` and retired Pullfrog/`online` rows).
   - Check those multipliers against measured quota burn: `v_subscription_cost` gives each pool's daily weekly burn, seat $, and API $, and `bun packages/server/scripts/subscription-weights.ts [--days 28]` (read-only through `/api/query`, `QUEST_INGEST_URL` plus `QUEST_QUERY_TOKEN`) fits per-model quota weights inside mixed pools by NNLS over hourly buckets, printing each model's measured multiplier beside the published one. Cite only models without `sparse`, `collinear`, or `pinned` warnings in a pool without `thin`, as evidence for a pool-level multiplier refresh, never as exact per-PR cost.
   - Review status of active cohorts and cross-link their dedicated readout quests (`experiments/m-single-opus-readout`).
   - Any proposal to relax or remove a gate needs a preregistered minimum sample size and confidence bounds, plus maintainer sign-off before changing the gate. Use `quest query` over `v_landed` left-joining `v_escaped_bugs` (and historical `decisions` where populated before hosts stopped posting them in [PR #2497](https://github.com/kixel-ai/quest/pull/2497)) to compute the upper bound on 7-day escapes, counting each PR once after seven days ([Maintainer decision](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)).
   - Recommend any order, harness, or effort change as a maintainer decision in the PR; never change policy unasked.
2. **Vendor model pins & cloud provider IDs (`packages/cli/src/review/models.ts`):**
   - Compare pinned IDs (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) against each vendor's newest models of the same tier; bump stale IDs directly (no decision needed) and verify both CLIs accept the IDs and efforts (still refusing `max`).
   - Verify Claude pins map cleanly to Bedrock, Vertex, and Foundry `provider_ids` (file a follow-up issue if any provider lacks the new ID).
   - Refresh external benchmark rows (only suites with stated effort and cost/task) if comparing a new model generation against the PR frontier.
3. **Sandbox check:**
   - `just review-sandbox` is ready for weekly and CLI-upgrade host timers, whose deployment is tracked in [host configuration](https://github.com/kixel-ai/dotfiles/issues/758). It covers Claude, Codex, and Antigravity on Linux and macOS. Run `just review-sandbox` through `quest gate` here whenever bumping a pinned model ID or checking a new CLI (rechecking [openai/codex#49333](https://github.com/openai/codex/issues/49333), print-mode `statusLine`, and Codex worktree hooks).
4. **Recurrence:**
   - **Where the next run goes:** keep this file in the lowest milestone from `m1` onward that has another open quest (`quest/m1/model-check.md` today), carrying forward updated pins, tallies, and check-first notes, and update the header comment in `packages/cli/src/review/models.ts` from "each milestone" to "each month" on the next run.
   - **What gates it:** `## Scheduled` set one month after the local run date (never `## Required: /quest/m0/README.md`).
   - **When it ends:** recurs indefinitely while Quest ships built-in model ladders.

## Role

- advice
