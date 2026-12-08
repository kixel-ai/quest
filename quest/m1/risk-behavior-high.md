# [S] Rate every behavior change in quest high

## Goal

`quest`'s own `RISK.md` rates every change that ships behavior `high`: any change to what a release, the Worker, or the cache Worker does, plus everything under `assets/` and the existing `## High` paths. Tests, documentation, removal-only `quest/` plans, and behavior-preserving refactors under the existing `## Low` patterns (`test/**`, `packages/cli/**`, `scripts/**`) stay `low`.

Non-goals: changing `packages/core/src/core/risk.ts` (`ALWAYS_HIGH`, `NEVER_LOW`, or the built-in floors), any other repository's risk tiers, or the `## Low` and `## High` path lists.

## Plan

Decided 2026-12-08 (maintainer, /quest-run): ✅ behavior changes high, tests/docs-only low (rejected: everything high; keep `RISK.md` as is). ✅ keep behavior-preserving `packages/cli/**`/`scripts/**` refactors low (rejected: make them high too). The maintainer kept `assets/` high: "assets are high risk, keep it that way. This entire repo should be high risk because of the blast radius."

- Rewrite `RISK.md`'s prose: replace "Everything else that changes behavior is medium, which is most changes" with high, so a new or changed command or option, a bug fix, an additive export or field, and a dependency or pin bump all rate `high`. Drop the medium-only reasoning (the three "A change is high when…" cases fold into the general rule; keep their concrete examples where they still help the classifier). Keep the Low paragraph and the `## Low` / `## High` lists unchanged.
- State that the `## Low` patterns admit a low change only when it leaves behavior unchanged, as they say today, so a behavior change under `packages/cli/**` or `scripts/**` still rates `high`.
- `RISK.md` is in `ALWAYS_HIGH`, so this PR is itself `high` and needs the maintainer's pick.
- [kixel-ai/quest#1558](https://github.com/kixel-ai/quest/pull/1558)'s built-in `medium` floor for agent-instruction edits in other repositories stays (the maintainer kept it) and is independent of this change: it sets a floor, and this repository's `RISK.md` lifts behavior above it.
- Verify by classifying a sample of recently merged PRs with `quest review`'s classifier against the new `RISK.md` (behavior changes `high`, tests/docs/plan removals `low`), recording the sample and results in the PR's `## Validation`.

## Waiting

- Maintainer: Which changes, if any, should `quest`'s rewritten `RISK.md` still rate `medium`? Today `RISK.md` names this repository's own agent instructions (`AGENTS.md`, `CONTRIBUTING.md`, `REVIEW.md`), its CI and check scripts, and dependency or pin bumps as medium; the 2026-12-08 decision makes behavior changes high and tests/docs low but did not place these.
  - Keep this repository's own agent instructions and additions to `quest/` plans `medium` (the built-in floors), and rate dependency/pin bumps and behavior-changing check scripts `high` (Recommended) - instructions and plans ship no behavior to installed repositories, while bumps and gate changes do
  - Rate all three `high`, leaving only the built-in `quest/` addition floor at `medium` - simplest rule, but every `AGENTS.md` wording edit then waits on a high review
  - Rate own agent instructions `low` as documentation - fewest high reviews, but the `NEVER_LOW` instruction floor from [kixel-ai/quest#1558](https://github.com/kixel-ai/quest/pull/1558) would contradict it once that lands

## Related

- [Caused by lines carry a severity](/quest/m1/caused-by-severity.md) - would measure whether the wider high tier catches more culprits
- [Enforce a built-in medium review floor for agent-instruction changes](/quest/m1/risk-instruction-medium-floor.md) - the independent built-in floor
