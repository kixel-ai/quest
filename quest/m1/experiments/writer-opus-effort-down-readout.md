# [S] Read out the Opus 5.6 writer effort-down experiment

## Goal

Once `writer-opus-effort-down` (25% one rung leaner: `S: low, M: low, L: medium, XL: high` vs 75% current Opus 5.6 ladder across `S`–`XL` code quests) has accumulated a mature cross-repo sample in ClickHouse, read out total PR cost, review rounds, first-round fixed findings, and mature 7-day escapes per size and propose to the maintainer which sizes to promote or keep unchanged.

Non-goals: changing reviewer ladders (owned by [m-single-opus-readout.md](/quest/m1/experiments/m-single-opus-readout.md) and [model-check.md](/quest/m1/model-check.md)) or enrolling `advice` quests.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_writer_pulls`, `v_sessions`, `v_pr_cost`, `v_landed`, `v_escaped_bugs`) for `s-opus-effort-down`, `m-opus-effort-down`, `l-opus-effort-down`, and `xl-opus-effort-down` (pooled and stratified by `S`, `M`, `L`, `XL`), including closed-unmerged PRs for cost and round metrics and restricting 7-day `## Caused by` escapes to mature merged PRs.
- Compare control (`A`: `S/M` medium, `L` high, `XL` xhigh) vs treatment (`B`: `S/M` low, `L` medium, `XL` high) per size:
  - Total PR cost (implementing + iterating + reviewing + post-merge `## Caused by` fixes) in API $ and published/realized subscription $.
  - Review rounds per PR, first-round fixed findings per PR, hand-back / `review_stall` rate, and fallback rate.
  - Mature 7-day escaped-bug rate with Wilson 95% confidence bounds (marking `XL` thin if sample size is small).
- Put per-size promote / keep decisions to the maintainer and move the ended cohorts to `ENDED_EXPERIMENTS` in `packages/core/src/experiments.ts`.

## Role

- advice

## Required

- [End claude-ask and launch 75/25 review-m-single-opus and writer-opus-effort-down experiments](/quest/m0/token-efficiency/experiments-opus-effort-and-m-single-seat.md) - experiment must roll out before collecting the mature 14-day sample

## Related

- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/review/models.ts` ladders
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - concurrent reviewer-surface experiment readout
