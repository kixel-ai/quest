# [S] Spike orthogonal mSPRT sequential experiment backtest

## Goal

Validate always-valid sequential stopping rules (mSPRT / e-values) and orthogonal experiment layering via a zero-LLM offline simulation and ClickHouse backtest, and publish a measured go/no-go report in `docs/spikes/sequential-experiments.md`:

1. **Primary validation on calibrated simulated streams:** construct Monte Carlo null and effect streams fitted to ClickHouse's empirical heavy-tailed realized PR cost (`v_pr_cost` / `v_subscription_multipliers`), review-round, stall, and 7-day escape distributions (`ui_writer_pulls`, `ui_reviewer_pulls`, `v_escaped_bugs`) to verify anytime-valid Type-I error (`<= alpha = 0.05` under continuous hourly/daily peeking) and time-to-decision speedup vs fixed 14-day readouts.
2. **Historical cohort replay on real readouts:** replay historical cohorts that actually reached a readout — `claude-ask` and `review-m-single-opus` (scheduled to read out on 2027-01-08, plus active `s-astra-opus`..`xl-astra-opus` if read out by then; excluding 1–3 day aborted pilots in [experiments.ts](/packages/core/src/experiments.ts) that never had a mature readout) — to verify chronological stopping agreement against mature outcomes.
3. **Two-horizon governance & enrollment-calibrated escape margin:** calibrate the target governance model:
   - **Auto-halt guardrail (fast horizon):** automatically stop catastrophic regressions (`>2x` realized cost/stall rate or statistically significant 7-day escape spike) with zero human delay.
   - **Winner graduation (mature horizon):** keep a `10%` perpetual holdout floor and emit a **1-click maintainer graduation recommendation** once the confidence sequence clears `alpha = 0.05` two-sided on cost/rounds and zero regression in `severity = 'high'` escapes. Instead of hardcoding an unreachable `+1.0 pp` escape non-inferiority margin, compute **exact achievable non-inferiority margins at real fleet enrollment rates** across 7-day, 14-day, and 28-day horizons (e.g., at ~520 treated PRs/week for 25% of fleet volume) and recommend a fleet-resolvable margin.
4. **Orthogonal layering audit:** verify empirically on historical PRs enrolled in concurrent writer + reviewer cohorts whether disjoint hash-prefix layers (writer model/effort, reviewer lineup/prompt, skill/prose ablation, queue policy) exhibit detectable interaction bias and whether CUPED variance reduction or minimum cell floors are needed before amending `AGENTS.md`'s 1-experiment-per-surface cap.

**Kill criteria:** abort sequential/orthogonal automation if simulated anytime-valid Type-I error exceeds `alpha = 0.05` (or sequential rules disagree with a mature historical readout on `review-m-single-opus` / `claude-ask`), OR if mSPRT fails to cut median time-to-decision by `>=40%` on cost/round guardrails compared to fixed 14-day readouts on calibrated effect streams.

Non-goals: amending `AGENTS.md` or `packages/cli/test/experiments.test.ts` during the spike, enabling zero-human auto-promotion, or running any LLM calls.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` of Software Factory 2.0 spikes):

- ✅ Keep `AGENTS.md`'s 1-experiment-per-surface cap intact during spikes; run this mSPRT study as zero-LLM offline work first, and gate orthogonal experiment layers and live `REVIEW.md` prose ablation on this spike passing (rejected: amending `AGENTS.md` immediately before validating sequential error rates; keeping static 14-day 75/25 readouts permanently).
- ✅ Target hybrid governance for eventual live graduation: auto-halt catastrophic regressions automatically (`>2x` cost/stall or significant 7-day escape spike), keep a `10%` perpetual holdout floor, and require a 1-click maintainer pick to graduate a winner (rejected: full zero-human auto-promotion; advisory-only alerts with no auto-halt).
- ✅ Compute achievable 7-day escape non-inferiority margins at real fleet enrollment rates (7d/14d/28d horizons) and propose a fleet-resolvable margin instead of hardcoding `+1.0 pp` (which requires ~17 weeks at 25% fleet volume and a 12.2% baseline escape rate) (rejected: keeping `+1.0 pp` hardcoded).

Implementation guidance:

1. **Empirical distribution fit & simulated streams (`quest query`):**
   - Extract 28-day empirical per-PR realized sub-$, review rounds, stall rates, and mature 7-day escape rates by severity (`v_pr_cost`, `ui_writer_pulls`, `ui_reviewer_pulls`, `v_escaped_bugs`).
   - Implement mixture SPRT (mSPRT) / betting e-value confidence sequences for heavy-tailed continuous metrics (log-transformed / Winsorized cost vs raw mean) and binary rates, with unit tests verifying `<= 0.05` false-positive rate across >=1,000 simulated null streams under continuous peeking and measuring time-to-decision speedup across realistic effect sizes (`15%`, `25%`, `50%` cost/round deltas).
2. **Achievable non-inferiority power curve & historical replay:**
   - Tabulate minimum detectable non-inferiority margins at 80% power for 7-day, 14-day, and 28-day horizons across real per-size enrollment rates (`XS`–`XL`, 75/25 and 50/50 splits, with a 10% perpetual holdout).
   - Replay `claude-ask` and `review-m-single-opus` (and `s-astra-opus`..`xl-astra-opus` if read out) chronologically against their final mature readouts.
   - Check cross-surface interaction terms on PRs concurrently enrolled in writer + reviewer cohorts.
3. **Deliverable:**
   - Commit `docs/spikes/sequential-experiments.md` plus tested mSPRT library/simulator code and a concrete go/no-go recommendation on amending `AGENTS.md` + unlocking live prose ablation.

## Scheduled

- 2027-01-09 - wait for `review-m-single-opus`'s 2027-01-08 mature readout so historical agreement checks include a full mature cohort

## Related

- [Software Factory 2.0 spikes](/quest/m1/factory-2/README.md) - parent epic
- [Spike escape-to-guard lint compiler and 30-day backtest](/quest/m1/factory-2/spike-escape-to-guard-compiler.md) - live `REVIEW.md` prose ablation waits on this spike's go decision
- [Spike signed dynamic policy bundle and quota shadow-price simulator](/quest/m1/factory-2/spike-policy-bundle-and-quota-router.md) - runtime delivery surface for dynamic experiment layers
- [Unified A/B experiment framework](/quest/m1/experiments/README.md) - existing declarative registry and readouts
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - mature reviewer cohort scheduled for 2027-01-08
