# [S] Read out the Claude review pilot (claude-ask)

## Goal

Once the CLI pilot release has rolled out across agent hosts and accumulated a mature cross-repo sample, read out the 25% Claude review experiment (`claude-ask` across `XS`–`XL`) using `#models/health` (`#models/experiments` alias) and ClickHouse (`quest query`), and propose to the maintainer whether to promote, widen, or drop the treatment.

Non-goals: changing other model ladders (owned by [model-check.md](/quest/m1/model-check.md)) or building new dashboard views.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_reviewer_pulls`, `v_sessions`, `v_landed`, `v_escaped_bugs`) for `claude-ask` (pooled and stratified by `XS`–`XL`), including closed-unmerged PRs for cost and catch metrics and restricting 7-day `## Caused by` escapes to mature merged PRs.
- Compare the two arms on cost and quality
  - API list-price and `$200/mo` subscription-effective cost per PR and per fixed finding (and Claude cache-read/write token burn).
  - Findings/PR, fixed %, refuted %, unique catches per shared PR (findings Codex missed), wrong-approach PRs, and mature 7-day escapes with Wilson 95% confidence bounds.
- Put promote / widen / drop decisions for `claude-ask` (all sizes vs small/medium sizes only) to the maintainer with the evidence and retire ended cohorts from `packages/core/src/experiments.ts`.

## Role

- advice

## Waiting

- Live pilot sample: wait at least 14 days after the CLI pilot release rolls out across agent hosts so `claude-ask` accumulates mature merged PRs with 7-day escape windows in ClickHouse (`#models/health`).

## Related

- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` ladders
