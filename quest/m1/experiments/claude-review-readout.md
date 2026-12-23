# [S] Read out the Claude review pilot (claude-ask)

## Goal

Once the CLI pilot release has rolled out across agent hosts and accumulated a mature cross-repo sample, read out the 25% Claude review experiment (`claude-ask` across `XS`–`XL`) using `#models/health` (`#models/experiments` alias) and ClickHouse (`quest query`), and propose to the maintainer whether to promote, widen, or drop the treatment.

Non-goals: changing other model ladders (owned by [model-check.md](/quest/m1/model-check.md)) or building new dashboard views.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_reviewer_pulls`, `v_sessions`, `v_landed`, `v_escaped_bugs`) for `claude-ask` (pooled and stratified by `XS`–`XL`), including closed-unmerged PRs for cost and catch metrics and restricting 7-day `## Caused by` escapes to mature merged PRs.
- Count only rounds `claude-opus-5-6` ran, from 2026-12-21. Earlier ones compare the arms on Opus 5.5.
- Split at the release carrying [#2375](https://github.com/kixel-ai/quest/pull/2375). From it, Claude's cost includes judging Codex's findings (a second turn in the direct arm), and Claude skips later rounds Codex passes. Compare each arm's first round on a PR, whose own findings Claude still reports before it sees Codex's.
- Expect a trade-off rather than a free saving. On Opus 5.5 at size `M` (12-17 to 12-21), the direct ask cost $1.71 per PR against $3.45, but its findings led to 0.82 fixes per PR against 1.78.
- Compare the two arms on cost and quality
  - API list-price and `$200/mo` subscription-effective cost per PR and per fixed finding (and Claude cache-read/write token burn).
  - Findings/PR, fixed %, refuted %, unique catches per shared PR (findings Codex missed), wrong-approach PRs, and mature 7-day escapes with Wilson 95% confidence bounds.
- Put promote / widen / drop decisions for `claude-ask` (all sizes vs small/medium sizes only) to the maintainer with the evidence and retire ended cohorts from `packages/core/src/experiments.ts`.

## Role

- advice

## Waiting

- Live pilot sample: wait until 2027-01-04, 14 days after `claude-opus-5-6` replaced Opus 5.5 in reviews, so `claude-ask` accumulates mature merged PRs with 7-day escape windows in ClickHouse (`#models/health`).

## Related

- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/review/models.ts` ladders
