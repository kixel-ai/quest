# [S] Read out Claude review pilots (claude-ask and xl-opus-xhigh)

## Goal

Once [cli-and-claude-pilots.md](/quest/m1/experiments/cli-and-claude-pilots.md) has rolled out across agent hosts and accumulated a mature cross-repo sample, read out both 25% Claude review experiments (`claude-ask` across `XS`–`XL` and `xl-opus-xhigh` on `XL`) using `#models/experiments` and ClickHouse (`quest query`), and propose to the maintainer whether to promote, widen, or drop each treatment.

Non-goals: changing other model ladders (owned by [model-check.md](/quest/m1/model-check.md)) or building new dashboard views.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_reviewer_pulls`, `v_sessions`, `v_landed`, `v_escaped_bugs`) for both `claude-ask` (pooled and stratified by `XS`–`XL`) and `xl-opus-xhigh` (on effective `XL`, stratified by nominal size / `review-shift` arm so `L`-shifted PRs do not confound nominal-`XL` comparisons), including closed-unmerged PRs for cost and catch metrics and restricting 7-day `## Caused by` escapes to mature merged PRs.
- Compare for each experiment:
  - API list-price and `$200/mo` subscription-effective cost per PR and per fixed finding (and Claude cache-read/write token burn).
  - Findings/PR, fixed %, refuted %, unique catches per shared PR (findings Codex missed), wrong-approach PRs, and mature 7-day escapes with Wilson 95% confidence bounds.
- Put promote / widen / drop decisions for both `claude-ask` (all sizes vs small/medium sizes only) and `xl-opus-xhigh` to the maintainer with the evidence and retire ended cohorts from `packages/core/src/core/experiments.ts`.

## Role

- advice

## Required

- [Emit multi-experiment routing from CLI and launch Claude review pilots](/quest/m1/experiments/cli-and-claude-pilots.md) - starts enrollment for both pilots

## Waiting

- Live pilot sample: wait at least 14 days after [cli-and-claude-pilots.md](/quest/m1/experiments/cli-and-claude-pilots.md) rolls out across agent hosts so both `claude-ask` and `xl-opus-xhigh` accumulate mature merged PRs with 7-day escape windows in ClickHouse (`#models/experiments`).

## Related

- [Render writer, reviewer, and breaker experiments in #models/experiments](/quest/m1/experiments/dashboard-ui.md) - live readout UI
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` ladders
