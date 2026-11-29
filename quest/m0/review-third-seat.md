# [M] Post review levels, and read out each seat and exploration arm

## Goal

Kixel Quest receives, with every `quest review` run, the level it reviewed at. `quest usage` then reads the posted runs back to report each seat's unique valid findings, each level's exploring arm against its first model's, and the `XXL` panel's cost and quality every 30 PRs reviewed at `XXL`, so the maintainer recalibrates the ceiling from evidence.

Non-goals: the advice, audit, and writer ladders, which a planning PR moves into [advise](/quest/m0/advise.md), [audit-pr](/quest/m0/audit-pr.md), and a new writer quest; stepping a stalled PR up a level ([stall detection](/quest/m0/advise-stop.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-run` on [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999), replacing the 7-rung ladder of 2026-11-27 and 2026-11-28):

- Levels? ✅ A PR's review level is its size (`XS`..`XL`), one step down for low risk, one up for high risk, and one up on a first stall, at most `XXL` ([stall detection](/quest/m0/advise-stop.md) hands a later stall, or any at `XXL`, back to the maintainer, as decided on [kixel-ai/quest#1009](https://github.com/kixel-ai/quest/pull/1009#issuecomment-7246837307)); `XXS` and `XXL` come only from those steps, and no quest or PR is sized either (rejected: the `0`–`6` `(size + risk)` rung numbering).
- Effort equivalence? ✅ Neon and Fable run at the same effort and every Codex model one step higher (Fable medium ≈ Astra high); Neon and Fable never run at low.
- Vendor preference? ✅ Codex first for reviews and audits, Neon then Fable for advice, Claude (Opus) for writing.
- Fallbacks? ✅ A plain priority order, not conditions: a level fills its seats left to right from the models that can run, with a vendor's second model last on the list, so at `XL` with Claude at its usage limit Sol fills Opus's seat ([2026-11-28](https://github.com/kixel-ai/quest/pull/999#issuecomment-7247240651); rejected: the literal "only without Neon" and "only without Codex" conditions, and seating one model per vendor before any second).
- Availability? ✅ Each ladder fills its seats left to right from the models that can run, falling through on not installed, logged out, or usage limit, recording the skip in the report and telemetry, and failing as an outage only when fewer can run than the level has seats; a writer at its usage limit waits instead (rejected: waiting on usage limits for reviews, advice, and audits).
- Exploration? ✅ On every ladder, 25% of PRs skip the first model, decided once per PR from a hash so its arm holds across rounds, while the level and which models can run still decide who reviews (rejected: reviews, advice, and audits only; reviews only). No arm or skip field goes on the wire: Kixel Quest recomputes the arm from the PR's identity, and each posted round names the model that ran ([kixel-ai/quest#1009](https://github.com/kixel-ai/quest/pull/1009#issuecomment-7246837307), [kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999#issuecomment-7247640505); rejected: `explored` and `skipped` on `ReviewRun`).
- Review ladder (seats; models; fallbacks, in order)? ✅
  - `XXS`: 1; Sol medium; Opus medium
  - `XS`: 1; Sol high; Opus medium
  - `S`: 1; Sol xhigh; Opus high
  - `M`: 2; Sol xhigh + Opus medium; Neon medium
  - `L`: 2; Sol xhigh + Opus high; Neon high
  - `XL`: 3; Astra high + Opus high + Neon medium; Sol xhigh, then Fable medium
  - `XXL` (the ceiling; a stall here hands back to the maintainer): 3; Astra xhigh + Fable high + Neon high; Sol xhigh, then Opus xhigh
  - (rejected: Sol and Astra both seated at `XL`; Sol at `XL` with Astra first appearing at `XXL`; Astra ahead of Sol on `M`–`L`; no Neon on any level)

Standing from 2026-11-28: a PR's level never lowers mid-PR; unique valid findings are tracked per seat; the ceiling is recalibrated every N PRs.

[kixel-ai/quest#999](https://github.com/kixel-ai/quest/pull/999) landed the levels, the review ladder in `REVIEWS`, fallthrough, the exploration arm, and the level floor, held per PR, in `src/cli/models.ts` and `src/cli/review.ts`, which print the level, the explored model, and each skip in the report and `--json`. A PR explores when the first byte of `sha256("review:<owner/repo>#<number>")` is below 64 (`explores("review", pull)`), which moves the level's first model last so it still stands in for one that cannot run; a branch with no PR yet draws none. What remains:

- `src/cli/review-record.ts`: send `level`, which `ReviewRun` has carried since [kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006), from `Reviewed` once kixel.quest stores it; its strict parser rejects a run carrying it until then.
- `src/cli/usage.ts`, on [usage reviews](/quest/m0/telemetry/usage-reviews.md)' reader of posted runs:
  - each seat's unique valid findings: findings on a multi-seat head that no other seat raised and that a later round fixed rather than refuted. Agent's recommendation: two seats raised the same finding when they name the same file and their lines lie within 3 of each other.
  - per level, the exploring arm, recomputed from each PR with the same hash, against the first model's: first-round findings, fix rate, 7-day escapes, and cost. Count a run in its arm only when its seats, in seat order, follow that arm's ranked order of the level's models and efforts and fill the level's seats; a run that named a reviewer with `--harness`, `--model`, or `--effort` breaks that order, effort, or count, and is left out of both arms. Agent's recommendation, as the rule reads on `XXS`, which Grok leads: count a Grok-arm run only when Grok reviewed and a skip-arm run only when Sol did, which also leaves out a run by a release from before Grok led `XXS`, whose Sol or Opus seat would pool the earlier Sol-versus-Opus split into Grok's.
  - Agent's recommendation: every 30 PRs reviewed at `XXL`, which are too rare for a daily readout, print each `XXL` seat's cost, unique valid findings, and escapes, for the maintainer to keep or change the panel.

Tests: a posted run carries what `Reviewed` holds; `quest usage` counts a finding two seats raised as unique to neither, and reports the exploring arm apart from the first model's.

## Waiting

- Maintainer: Should the per-level arm readout also count an `XXS` run whose first choice fell through, such as a Grok-arm PR that Sol reviewed while Grok was at its usage limit? Posted runs carry no skip, by the decision on kixel-ai/quest#1009 and #999, so the readout cannot tell that run from one by a release before Grok led `XXS`, which seats Sol in the Grok arm and Opus in the skip arm; Grok's quest had recommended counting a recorded fallthrough.
  - Count only first-choice runs (Recommended) - the existing rule already does, needs nothing on the wire, and keeps older releases' runs out; it drops the runs made while Grok or Sol was out
  - Put each run's skips on the wire - counts fallthrough runs in their arm, at the cost of reversing the decision to keep skips off `ReviewRun` and a kixel.quest schema change
- kixel-ai/kixel.quest: pins a `quest/core` whose `ReviewRun` has `level`, and deploys it. Check that kixel.quest's `src/rounds.ts` stores and returns it.

## Required

- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads a PR's posted review runs into `quest usage`

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - steps a stalled PR up a level and persists it across hosts
- [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md) - calibrates Astra, Fable, and Neon on the top levels
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks per-level findings, fix rate, spend, and escapes
