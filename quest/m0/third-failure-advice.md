# [M] Call the advisor on a PR's third review with open findings

## Goal

When a PR's third review run still has open findings, `quest review` runs the advisor even if scores are improving. The advisor picks one of: split the PR, redesign it, or continue with a behavior test that would have caught the recurring problem. The agent applies the pick without a new prompt.

Non-goals: more maintainer prompts, a cap on rounds, changing the Round 5 lock, or running this on `quest-plan/*`, `quest-import/*`, or contributor PRs.

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan`): ✅ trigger on the third failure and replace the `early-advise` pilot (rejected: waiting for the pilot; keeping only the stall rule).

Evidence, 4,579 PRs merged 2026-11-30 to 12-14: 738 PRs (16%) had three or more runs with findings, took 39% of spend, and 146 of them (20%) had an escaped bug within seven days. At size `M` the rate was 6.8% with no failed run and 20.4% with three or more. Harder PRs explain part of the gap, so this targets cost and rework and is not proven to cut escapes. After two days `early-advise` showed no difference in PRs reaching four runs (79 of 402 treated, 27 of 143 control).

- Count runs with at least one unrefuted finding per PR across heads, hosts, and `--new`, from the posted progress `quest review` already reads. Clean and replayed runs do not count.
- In `packages/cli/src/review.ts`, replace the `early-advise` score conditions with this trigger. A stall still takes precedence and keeps its authority to defer findings or unlock rounds. This trigger has neither.
- Fire once per PR. A later stall or the Round 5 lock handles a fourth failure.
- Give the advisor every earlier round's findings and outcomes, not only the open ones, so it can see what recurs. Require one of `split`, `redesign`, or `continue` in its structured reply, and for `continue` the behavior test to add.
- `split` lands the settled part and rewrites the quest to what remains. `assets/AGENTS.md`'s Execution section and the shared review rules forbid deferring in-scope work, so add an exception to both for a split the advisor ruled and the PR records in `## Decisions`.
- Remove `EARLY_ADVISE` from `packages/core/src/experiments.ts`. Ship to every PR rather than as an A/B, and compare runs per PR and cost per PR before and after with `quest query`.
- Update `assets/skills/review.md`. While there, align the Round 3 and Round 5 examples in `assets/skills/afk.md`, `run.md`, and `back.md`, as the issue below asks.
- Verification: tests for improving scores, a refuted-only run, a clean run between failures, `--new`, a second host, and a stall on the same round.

## Closes

- [#2268](https://github.com/kixel-ai/quest/issues/2268)

## Related

- [Cap concurrent experiments](/quest/m1/experiments/cap-at-two.md) - retires the other pilots
