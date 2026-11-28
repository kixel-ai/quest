# [M] Post review levels, skips, and exploration arms, and read out each seat

## Goal

Kixel Quest receives, with every `quest review` run, the level it reviewed at, the first model the PR's exploration arm moved last, if any, and each reviewer the run passed over with why. `quest usage` then reads them back to report each seat's unique valid findings, each level's exploring arm against its first model, and the `XXL` panel's cost and quality every 30 PRs reviewed at `XXL`, so the maintainer recalibrates the ceiling from evidence.

Non-goals: the advice, audit, and writer ladders, which a planning PR moves into [advise](/quest/m0/advise.md), [audit-pr](/quest/m0/audit-pr.md), and a new writer quest; stepping a stalled PR up a level ([stall detection](/quest/m0/advise-stop.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-run` on [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999), replacing the 7-rung ladder of 2026-11-27 and 2026-11-28):

- Levels? ✅ A PR's review level is its size (`XS`..`XL`), one step down for low risk, one up for high risk, and one up per stall, at most `XXL`; `XXS` and `XXL` come only from those steps, and no quest or PR is sized either (rejected: the `0`–`6` `(size + risk)` rung numbering).
- Effort equivalence? ✅ Neon and Fable run at the same effort and every Codex model one step higher (Fable medium ≈ Astra high); Neon and Fable never run at low.
- Vendor preference? ✅ Codex first for reviews and audits, Neon then Fable for advice, Claude (Opus) for writing.
- Fallbacks? ✅ Cross vendors: all models on one CLI are available or not together, so a level takes a second model from a vendor it already uses only when another vendor is missing.
- Availability? ✅ Each ladder fills its seats left to right from the models that can run, falling through on not installed, logged out, or usage limit, recording the skip in the report and telemetry, and failing as an outage only when fewer can run than the level has seats; a writer at its usage limit waits instead (rejected: waiting on usage limits for reviews, advice, and audits).
- Exploration? ✅ On every ladder, 25% of PRs skip the first model, decided once per PR from a hash so its seats stay the same across rounds, and recorded in telemetry as an arm (rejected: reviews, advice, and audits only; reviews only).
- Review ladder (seats; models; fallbacks, in order)? ✅
  - `XXS`: 1; Sol medium; Opus medium
  - `XS`: 1; Sol high; Opus medium
  - `S`: 1; Sol xhigh; Opus high
  - `M`: 2; Sol xhigh + Opus medium; Neon medium
  - `L`: 2; Sol xhigh + Opus high; Neon high
  - `XL`: 3; Astra high + Opus high + Neon medium; Sol xhigh (only without Neon), then Fable medium (only without Codex)
  - `XXL` (the ceiling; a stall here hands back to the maintainer): 3; Astra xhigh + Fable high + Neon high; Sol xhigh (without Neon), then Opus xhigh (without Codex)
  - (rejected: Sol and Astra both seated at `XL`; Sol at `XL` with Astra first appearing at `XXL`; Astra ahead of Sol on `M`–`L`; no Neon on any level)

Standing from 2026-11-28: a PR's level never lowers mid-PR; unique valid findings are tracked per seat; the ceiling is recalibrated every N PRs.

[kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999) landed the levels, the review ladder in `REVIEWS`, fallthrough, the exploration arm (`explores("review", branch)`, which moves the first model last so it still stands in for one that cannot run), and the level floor, held per PR, in `src/cli/models.ts` and `src/cli/review.ts`, which print the level, the explored model, and each skip in the report and `--json`. What remains needs the wire:

- `src/core/reviews.ts`: optional `level` (`XXS`..`XXL`), `explored` (`{ harness, model, effort }`), and `skipped` (`{ harness, model, effort, reason }[]`) on `ReviewRun`, strict when present and absent on stored runs, as `riskFile` is. `level` replaces the `rung` (`0..6`) [calibration schemas](/quest/m0/telemetry/calibration-schemas.md) plans; put all three in that schema-only PR if it has not landed, so kixel.quest pins once.
- `src/cli/review-record.ts`: send them from `Reviewed` once kixel.quest stores them.
- `src/cli/usage.ts`, on [usage reviews](/quest/m0/telemetry/usage-reviews.md)' reader of posted runs:
  - each seat's unique valid findings: findings on a multi-seat head that no other seat raised and that a later round fixed rather than refuted. Agent's recommendation: two seats raised the same finding when they name the same file and their lines lie within 3 of each other.
  - per level, the exploring arm against the first model's: first-round findings, fix rate, 7-day escapes, and cost.
  - Agent's recommendation: every 30 PRs reviewed at `XXL`, which are too rare for a daily readout, print each `XXL` seat's cost, unique valid findings, and escapes, for the maintainer to keep or change the panel.

Tests: `parseReviews` with and without `level`, `explored`, and `skipped`, rejecting an unknown level or a malformed skip; a posted run carries what `Reviewed` holds; `quest usage` counts a finding two seats raised as unique to neither, and reports the exploring arm apart from the first model's.

## Waiting

- kixel-ai/kixel.quest: pins a `quest/core` whose `ReviewRun` has `level`, `explored`, and `skipped`, and deploys it. Check that kixel.quest's `src/rounds.ts` stores and returns those fields.

## Required

- [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) - adds the `ReviewRun` fields kixel.quest pins, where `level`, `explored`, and `skipped` belong
- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads a PR's posted review runs into `quest usage`

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - steps a stalled PR up a level and persists it across hosts
- [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md) - calibrates Astra, Fable, and Neon on the top levels
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks per-level findings, fix rate, spend, and escapes
