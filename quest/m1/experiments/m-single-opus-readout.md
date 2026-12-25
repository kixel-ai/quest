# [S] Read out the M single-seat Opus review experiment

## Goal

Once `review-m-single-opus` (25% single-seat `claude-opus-5-6 high` vs 75% two-seat Opus-first + R1-only Astra-second on unguarded `M` writer PRs) has accumulated a mature cross-repo sample in ClickHouse, read out cost, review rounds, unique catches, and 7-day escapes and propose to the maintainer whether to promote single-seat Opus on `M`, drop it, and queue `review-opus-medium-ml` in the reviewer experiment slot next.

Non-goals: changing non-`M` review ladders (owned by [model-check.md](/quest/m1/model-check.md)) or relaxing contributor / protected-path two-seat guards.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_reviewer_pulls`, `v_sessions`, `v_pr_cost`, `v_landed`, `v_escaped_bugs`, `v_subscription_cost`) for `review-m-single-opus` (unguarded `M` writer PRs enrolled from the cohort's `start` date onward), including closed-unmerged PRs for cost/bounce metrics and restricting 7-day `## Caused by` escapes to mature merged PRs.
- Compare control (`A`: Opus-first + R1-only Astra-second) vs treatment (`B`: single-seat Opus 5.6 high):
  - Total PR cost and review cost in API $, published `$200/mo` subscription-effective $, and realized pool cost (`v_subscription_cost`).
  - Average review rounds, R1 clean %, bounce rate caused solely by Astra findings, and Astra unique fixed findings vs refuted findings in control `A`.
  - Mature 7-day escaped-bug rate with Wilson 95% confidence bounds and post-merge `## Caused by` fix spend.
- Put promote / drop decisions to the maintainer, move `review-m-single-opus` to `ENDED_EXPERIMENTS` in `packages/core/src/experiments.ts`, and propose whether to launch `review-opus-medium-ml` (75/25 Opus 5.6 `medium` vs `high` on `M`/`L`) in the freed reviewer experiment slot.

## Role

- advice

## Required

- [End claude-ask and launch 75/25 review-m-single-opus and writer-opus-effort-down experiments](/quest/m0/token-efficiency/experiments-opus-effort-and-m-single-seat.md) - experiment must roll out before collecting the mature 14-day sample

## Related

- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/review/models.ts` ladders
- [Read out the Opus 5.6 writer effort-down experiment](/quest/m1/experiments/writer-opus-effort-down-readout.md) - concurrent writer-surface experiment readout
