# [S] Read out the M single-seat Opus review experiment

## Goal

Once the PRs `review-m-single-opus` enrolled (25% single-seat `claude-opus-5-6 high` vs 75% two-seat Opus-first + R1-only Astra-second on unguarded `M` writer PRs, 2026-12-25 to 2026-12-27) have mature 7-day escape windows in ClickHouse, read out cost, review rounds, unique catches, and 7-day escapes, and propose to the maintainer whether that evidence supports or reverses the [2026-12-27 decision](/docs/decisions/2026-12-27-single-seat-writer-reviews.md) to seat Opus alone on every writer PR, and whether to queue `review-opus-medium-ml` in the reviewer experiment slot next.

Non-goals: changing non-`M` review ladders (owned by [model-check.md](/quest/m1/model-check.md)) or relaxing the contributor two-seat guard.

## Plan

- Pull per-arm intent-to-treat and actual-model outcomes from ClickHouse (`ui_reviewer_pulls`, `v_sessions`, `v_pr_cost`, `v_landed`, `v_escaped_bugs`, `v_subscription_cost`) for `review-m-single-opus` (unguarded `M` writer PRs enrolled between the cohort's `start` and `end` dates; hosts that upgraded late may have drawn after `end`), including closed-unmerged PRs for cost/bounce metrics and restricting 7-day `## Caused by` escapes to mature merged PRs. Check `unknown` for missing draws. Older clients also left deliberate exclusions unmarked, and clients before [`#2863`](https://github.com/kixel-ai/quest/pull/2863) kept `twoSeats` M PRs (already reviewed by two seats on an earlier head or previously guarded) in both arms rather than recording them `excluded`—filter out pre-existing two-seat PRs symmetrically across **both** arms `A` and `B` (never arm `B` alone) so control arm `A` is not biased toward longer PRs. Note also that [`#2719`](https://github.com/kixel-ai/quest/pull/2719) bumped `REVIEWS.M` Astra from `medium` to `high` on 2026-12-26 mid-experiment, changing control arm `A`'s Seat 2 effort, and [`#2850`](https://github.com/kixel-ai/quest/pull/2850) returned it to `medium`—split **both** arms by the same three rollout periods (before `2026-12-26T17:36Z`, until the release that ships `#2850`, and after it) rather than pooling them blindly, and check arm `A`'s periods against its second seat's recorded effort, since hosts upgrade at different times and arm `B` has no second seat to split by. Use the first real arm across heads and omit PRs recorded only as `excluded`.
- Compare control (`A`: Opus-first + R1-only Astra-second) vs treatment (`B`: single-seat Opus 5.6 high):
  - Total PR cost and review cost in API $, published `$200/mo` subscription-effective $, and realized pool cost (`v_subscription_cost`).
  - Average review rounds, R1 clean %, bounce rate caused solely by Astra findings, and Astra unique fixed findings vs refuted findings in control `A`.
  - Mature 7-day escaped-bug rate with Wilson 95% confidence bounds and post-merge `## Caused by` fix spend.
- State whether the short enrollment leaves either arm too thin to conclude from. Put a keep / reverse recommendation to the maintainer (the cohort already sits in `ENDED_EXPERIMENTS` in `packages/core/src/experiments.ts`), and propose whether to launch `review-opus-medium-ml` (75/25 Opus 5.6 `medium` vs `high` on `M`/`L`) in the freed reviewer experiment slot.

## Role

- advice

## Scheduled

- 2027-01-08 - 14 days after launch, so enrolled PRs have mature 7-day escape windows

## Related

- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/review/models.ts` ladders
