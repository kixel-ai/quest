# [S] Credit writer-skip results to the writer that ran

## Goal

The 25% writer skip only gives Sol samples. A quest that skips its size's first writer falls through to Claude like any other quest when Codex can't run, rather than waiting as an outage of its arm. `quest usage` credits each quest's results to the writer that ran, with no skip-arm rollup.

Non-goals: the writer advisor A/B, whose arms differ in behavior and stay read by arm and cohort ([Advisor trial readout](/quest/m0/advisor-readout.md)); the review, advice, and audit ladders, which already credit results to the model that ran.

## Plan

Decided 2026-11-28 (maintainer, `/quest-run` on [kixel-ai/quest#1014](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)): results are credited to the model that ran, not to the one the skip would have seated. The skip only generates samples for the other models, with no arm bookkeeping or inclusion rules.

[kixel-ai/quest#1012](https://github.com/kixel-ai/quest/pull/1012) shipped the writer skip as an arm before that decision. What remains:

- `src/cli/models.ts`: `questWriters` gives an exploring quest its size's writers with the first moved last, using `ranked`, instead of dropping the first. It still leaves the advisor A/B, so the advisor readout never counts a quest Sol wrote. Rewrite its doc comment, which says the arm "stays clean".
- `src/cli/usage.ts`: drop the `skips` rollup (`SkipRow`, which counts by assignment). The per-writer rows already credit a PR to its `Implementer:` writer, so Sol's quests read out against Claude's there, a skipped quest's fallthrough and a hand-picked start included.
- `README.md` and `quest unblocked --help`: say an exploring quest falls back to Claude, and drop "`quest usage` recomputes the arm" and the outage of the skip arm.

Tests: an exploring quest lists Sol, then Claude, and starts on Claude where Codex is logged out; `quest usage --json` has no `skips` and counts that quest under Claude's writer row.

## Related

- [Advisor trial readout](/quest/m0/advisor-readout.md) - the writer A/B the skip stays out of
