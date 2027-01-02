# [M] Model check

## Goal

Each month, audit `quest`'s built-in model tables (`packages/cli/src/review/models.ts`) against live ClickHouse outcomes and each vendor's newest models, bump stale model IDs (without requiring a decision when staying in the same vendor tier), propose any ladder/effort/cohort adjustments to the maintainer with evidence, and confirm `just review-sandbox` passes on any bumped or newly added CLI. This audit recurs indefinitely while Quest maintains built-in model ladders.

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ drop `## Required: /quest/m0/README.md` (which deadlocked this check since 2026-11-09's [#584](https://github.com/kixel-ai/quest/pull/584) while `m0` continuously refills with breakage and externally gated CI quests, even though `m1` already ranks behind ready `m0` quests) so the overdue audit runs now, and switch recurrence to a monthly `## Scheduled` cadence (rejected: deferring to `2027-01-08`; keeping `## Required: /quest/m0/README.md`).

Last run: **2026-12-28** ([#2928](https://github.com/kixel-ai/quest/pull/2928)). Summary carried forward:

- **Pins verified current (no bumps):** `claude-opus-5-6` (2026-12-21; Claude Code 2.1.354; Bedrock `global.`/`us.anthropic.claude-opus-5-6`, Vertex `claude-opus-5-6@default`, Foundry `claude-opus-5-6`), `gpt-6.3-astra` (2026-12-11; Codex 0.177.4), `gemini-4-neon` (2026-11-18; `agy` 1.6.1). New speed-tier release `gemini-helium` (2026-12-18, `$1.50/$7.50`, Priors `55.3` vs Neon `59.3`, Terminal-Bench 4.1 `60.6–62.1%` at `xhigh`) added to `v_subscription_multipliers` (`52.08x`) and `ui_prompt_cache` (`$1.425/1M`), not substituted for Neon.
- **Multipliers refreshed (`v_subscription_multipliers`):** matured `gpt-6.3-astra` (`45.94x` → `52.40x`, validated by 6-day ClickHouse `52.71x` aggregate and 28-day NNLS `47.38x` over 105h with 0 warnings) and `gemini-4-neon` (`48.04x` → `52.20x`; NNLS `151.79x` over 90h had low `R² = 0.243`, so kept Priors); updated Claude Ultra to steady-state SemiAnalysis figures (`claude-opus-5-6` `57.32x`, `claude-opus-5-5` `58.60x`, `claude-sonnet-5-5`/`5-6` `42.70x`) by dividing out Anthropic's temporary Dec 21–Jan 3 2× holiday promo; mapped `gemini-4-hydrogen-tiered` (`52.20x`) and `gemini-helium` (`52.08x`).
- **Outcomes & cohorts:** Opus 5.6 led Astra 6.3 on steady-state sub cost (3.7–5.7× cheaper across `XS`–`L`) and first-round findings, while Dec 27–28 cohorts (`*-astra-high-opus-base`, `review-opus-medium`, `review-m-single-opus`) and Opus 5.6 writers still had 0 mature 7-day escapes; no ladder/effort changes proposed yet.
- **Sandbox & upstream:** weekly/CLI-upgrade `just review-sandbox` timers are deployed ([host configuration](https://github.com/kixel-ai/dotfiles/issues/758) closed), and [openai/codex#49333](https://github.com/openai/codex/issues/49333) closed 2026-11-29.

Check-first notes for **2027-01-28**:

- Verify `mypriors.com/subsidies` post-Jan-3 (after Anthropic's 2× promo expires) to confirm steady-state Claude Ultra multipliers (`57.32x` Opus 5.6, `42.70x` Sonnet 5.6, and whether Sonnet 5.6 / Haiku 5.5 estimates matured), and recheck `xai/grok-5` / `grok-5-beta` (`45.50x` preliminary X Ultra multiplier and full-list-price beta aliasing from `#3143`) once `grok-5` GA pricing and steady-state X Ultra limits settle. Check whether the `claude-fable-5-2` multiplier in `packages/server/migrations/views/spend.sql` was halved twice (`24.60x ÷ 2 = 12.30x`).
- Read out mature 7- and 28-day outcomes for `review-opus-xhigh` (plus the ended `s-astra-high-opus-high` .. `xl-astra-high-opus-high`, `m-opus-xhigh` .. `xl-opus-xhigh`, `s-astra-high-opus-base` .. `xl-astra-high-opus-base`, `review-opus-medium`, and the 2-day `review-m-single-opus` cohorts). When reading `review-m-single-opus` (archived protocol in [m-single-opus-readout.md](https://github.com/kixel-ai/quest/blob/20ff48b39/quest/m1/experiments/m-single-opus-readout.md)), filter pre-existing two-seat PRs symmetrically from both arms (`#2863`) and split both arms across the `#2719` (`high`) and `#2850` (`medium`) control-seat effort periods rather than pooling blindly.
- Re-check `claude` pool `subscription-weights.ts` fit once zero-priced (`monthly_usd = 0`) seats and post-promo steady-state quota burn settle, and re-check `gemini` pool NNLS `R²` with a full month of samples.
- Evaluate whether `gemini-helium` warrants an XS/speed fallback test if Neon/Claude/Codex quota pressure justifies it.

Current built-in ladders in `packages/cli/src/review/models.ts` (2027-01-01), which a host may replace in its [`models.json`](/docs/routing.md#configure-a-hosts-models):

- **Writers** lead with Opus 5.6 (`XS` medium, `S`–`XL` high), then Astra 6.3 (`XS` medium, `S`–`XL` high); Neon is reserved for advice and backup review only, never code implementation. No writer experiment runs, so starts and iterates both run the size's writer ladder; a host may split a size's starts with `writerStarts`.
- **Advice** (`## Role: advice` quests and second opinions) runs Antigravity Neon first, then Opus 5.6 (`medium` for `XS`/`S`, `high` for `M`–`XL`), never Codex/Astra.
- **Reviews** run Opus 5.6 alone for XS (`medium`) and S (`high`), with Astra medium as its fallback and the second seat on guarded PRs (Neon third across all sizes). M and up seat Opus 5.6 high first and Astra second (`M`/`L` medium, `XL` high), with Neon as backup; later rounds of an unguarded writer PR skip Astra until a new file enters the diff. `review-opus-xhigh` runs Opus 5.6 `xhigh` on a quarter of unguarded writer `M`–`XL` code PRs. An unguarded PR that changes only `quest/` or non-instruction `*.md` files seats Opus alone at its level's effort, with Astra as its fallback.

What to check each run:

1. **Routing & cohort audit (`quest query` / Quest Models):**
   - Pull per-cell writer and reviewer outcomes since the last run from time-filtered ClickHouse views (`v_sessions`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs`), computing **subscription-effective cost** on $200/mo plans by dividing per-model API list-price cost by `v_subscription_multipliers` alongside raw API cost (`v_pr_cost`), first-round findings/PR, review rounds, fall-throughs/outages, and mature 7- and 28-day `## Caused by` escapes (`v_escaped_bugs`). Use the dashboard's Models reports (`models`: `sub_spend_usd` from `ui_models`; `reviewers`: `sub_spend_usd`, `sub_per_pr_usd`, `sub_per_fix_usd` derived from `ui_reviewer_pulls.sub_cost`) for lifetime context only (neither view is time-filtered). Refresh `v_subscription_multipliers` against [mypriors.com/subsidies](https://mypriors.com/subsidies) whenever a vendor changes $200 plan quotas or releases a new model (keeping steady-state non-promo values when a short vendor promo is active). Attribute every run by the model and effort that actually ran (`#1014`), keep thin cells visible and marked thin, and plot subscription cost vs quality as Mermaid quadrant charts + backing tables in the PR body (dropping retired `advisor-2026-11` and retired Pullfrog/`online` rows).
   - Check those multipliers against measured quota burn: `v_subscription_cost` gives each pool's daily weekly burn, seat $, and API $, and `bun packages/server/scripts/subscription-weights.ts [--days 28]` (read-only through `/api/query`, `QUEST_INGEST_URL` plus `QUEST_QUERY_TOKEN`) fits per-model quota weights inside mixed pools by NNLS over hourly buckets, printing each model's measured multiplier beside the published one. Cite only models without `sparse`, `collinear`, or `pinned` warnings in a pool without `thin`, as evidence for a pool-level multiplier refresh, never as exact per-PR cost.
   - Review status of active cohorts from `packages/core/src/experiments.ts` and ended cohorts from `packages/server/dashboards/experiments.ts`.
   - Any proposal to relax or remove a gate needs a preregistered minimum sample size and confidence bounds, plus maintainer sign-off before changing the gate. Use `quest query` over `v_landed` left-joining `v_escaped_bugs` to compute the upper bound on 7-day escapes, counting each PR once after seven days ([Maintainer decision](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)).
   - Recommend any order, harness, or effort change as a maintainer decision in the PR; never change policy unasked.
2. **Vendor model pins & cloud provider IDs (`packages/cli/src/review/models.ts`):**
   - Compare pinned IDs (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`) against each vendor's newest models of the same tier; bump stale IDs directly (no decision needed) and verify the CLIs accept the IDs and efforts (still refusing `max`).
   - Verify Claude pins map cleanly to Bedrock, Vertex, and Foundry `provider_ids` (file a follow-up issue if any provider lacks the new ID).
   - Refresh external benchmark rows (only suites with stated effort and cost/task) if comparing a new model generation against the PR frontier.
3. **Sandbox check:**
   - Weekly and CLI-upgrade host timers run `just review-sandbox` across Claude, Codex, and Antigravity on Linux and macOS ([host configuration](https://github.com/kixel-ai/dotfiles/issues/758)). Run `just review-sandbox` through `quest gate` here whenever bumping a pinned model ID or checking a new CLI (rechecking print-mode `statusLine` and Codex worktree hooks).
4. **Recurrence:**
   - **Where the next run goes:** keep this file in the lowest milestone from `m1` onward that has another open quest (`quest/m1/model-check.md` today), carrying forward updated pins, tallies, and check-first notes.
   - **What gates it:** `## Scheduled` set one month after the local run date (never `## Required: /quest/m0/README.md`).
   - **When it ends:** recurs indefinitely while Quest ships built-in model ladders.

## Role

- advice

## Scheduled

- 2027-01-28 - monthly cadence (last run 2026-12-28)
