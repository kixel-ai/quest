# [S] End claude-ask and launch 75/25 review-m-single-opus and writer-opus-effort-down experiments

## Goal

Retire the losing `claude-ask` reviewer experiment early (keeping `/code-review`), launch the 75/25 `review-m-single-opus` reviewer A/B testing single-seat Opus 5.6 high on unguarded `M` writer PRs, and launch the 75/25 `writer-opus-effort-down` writer A/B testing one effort rung lower on `S`–`XL` Opus 5.6 code writers while upholding the one-question-per-surface rule in `packages/cli/test/experiments.test.ts`.

Non-goals: launching a second concurrent reviewer experiment such as `review-opus-medium-ml` (queued until `review-m-single-opus` concludes), or changing `XS`/`S` single-seat reviews or `L`/`XL` two-seat code reviews.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after ClickHouse readouts showed `claude-ask` Arm B doubled Opus 5.5 mature 7-day escapes at 12.2% vs 5.9% and cut Opus 5.6 unique fixes by 54–79% across `n=1,987` PRs at 1.5–2.6× worse $/unique fix; Astra medium on `834` shared `M` PRs cost `$0.266` published sub-$/unique fix vs Opus's `$0.031` [8.6×] with a 63.5% refute rate; and the Dec 24 `#2429`/`#2447` natural experiment showed the lower Opus 5.6 writer effort rung cut total PR cost 30–49% with fewer R1 findings across `XS`–`L`):
- ✅ End `claude-ask` now and launch 75/25 `review-m-single-opus` in the reviewer experiment slot, amending the 2026-12-24 `M` two-seat rule for the 25% treatment arm (rejected: testing `review-opus-medium-ml` first; keeping `claude-ask` running until 2027-01-04).
- ✅ Launch 75/25 `writer-opus-effort-down` across `S`, `M`, `L`, and `XL` in the open writer experiment slot (rejected: `L`/`XL` only; leaving the writer slot empty).

Implementation:

- **End `claude-ask` (`packages/core/src/experiments.ts`, `packages/cli/src/review/review.ts`, `packages/cli/src/review/seats.ts`)**:
  - Move `CLAUDE_ASK` into `ENDED_EXPERIMENTS` with `end: "2026-12-25"` (retaining historical dashboard/ClickHouse readout labels).
  - Remove the active `CLAUDE_ASK` draw and `direct: routing?.experiments?.[CLAUDE_ASK.id] === "B"` branch so all first-round Claude reviews use `/code-review` (paired with [review-prompt-cache.md](/quest/m0/token-efficiency/review-prompt-cache.md)).
- **Launch `review-m-single-opus` (`packages/core/src/experiments.ts`, `packages/cli/src/review/review.ts`, `packages/cli/src/review/lineup.ts`)**:
  - Add `REVIEW_M_SINGLE_OPUS` (`id: "review-m-single-opus"`, `question: "review-m-single-opus"`, `surface: "reviewer"`, `sizes: ["M"]`, control `"A"` 192/256 = two-seat Opus-first + R1-only Astra-second, treatment `"B"` 64/256 = single-seat `opus("high")` with `astra("medium")` backup, `hashPrefix: "review-m-single-opus"`, `start` set to this PR's actual landing date).
  - Enroll only unguarded non-docs-only writer PRs whose effective review level is `M` (never contributors, protected paths, or markdown/quest-only PRs already single-seated). Record `experiments: { "review-m-single-opus": arm }` on `Routing` for every enrolled round, and respect the drawn seat count in `--accept` and `reviewLadder` without lowering a PR's prior two-seat floor.
- **Launch `writer-opus-effort-down` (`packages/core/src/experiments.ts`, `packages/cli/src/review/models.ts`)**:
  - Add four size cohorts sharing `question: "opus-effort-down"` (`surface: "writer"`, 75/25 split, `start` set to this PR's actual landing date): `s-opus-effort-down` (`S`: A = `opus("medium")`, B = `opus("low")`), `m-opus-effort-down` (`M`: A = `opus("medium")`, B = `opus("low")`), `l-opus-effort-down` (`L`: A = `opus("high")`, B = `opus("medium")`), and `xl-opus-effort-down` (`XL`: A = `opus("xhigh")`, B = `opus("high")`).
  - Populate `WRITER_MODELS` in `packages/cli/src/review/models.ts` for all four cohorts so `quest writers`, `quest next`, and `quest models --arm --cohort` route and retain arm attribution across iterates (`advice` quests stay excluded).
- **Tests, readouts & docs**: update `packages/cli/test/experiments.test.ts` (preserving the 1-question-per-surface invariant and hash distribution checks), `packages/cli/test/review*.test.ts`, `docs/routing.md`, and `docs/review.md`; set `## Scheduled` on [m-single-opus-readout.md](/quest/m1/experiments/m-single-opus-readout.md) and [writer-opus-effort-down-readout.md](/quest/m1/experiments/writer-opus-effort-down-readout.md) to 14 days after this PR lands so both accumulate mature 7-day escape windows.

## Required

- [Seat Opus first on M-XL reviews, skip Astra on R2+, and single-seat markdown/quest-only PRs](/quest/m0/token-efficiency/review-seat-order-and-plan-prs.md) - ensures the `review-m-single-opus` control arm measures the Opus-first + R1-only Astra baseline rather than the inverted Astra-first baseline

## Related

- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - scheduled readout for `review-m-single-opus`
- [Read out the Opus 5.6 writer effort-down experiment](/quest/m1/experiments/writer-opus-effort-down-readout.md) - scheduled readout for `writer-opus-effort-down`
