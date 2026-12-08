# [S] Rate every behavior change in quest high

## Goal

`quest`'s own `RISK.md` rates every change that ships behavior `high`: any change to what a release, the Worker, or the cache Worker does, plus everything under `assets/` and the existing `## High` paths. It also rates this repository's own agent instructions (`AGENTS.md`, `CONTRIBUTING.md`) and any change to what its CI and check scripts do `high`. Tests, documentation, removal-only `quest/` plans, and behavior-preserving refactors under the existing `## Low` patterns (`test/**`, `packages/cli/**`, `scripts/**`) stay `low`.

Non-goals: changing `packages/core/src/core/risk.ts` (`ALWAYS_HIGH`, `NEVER_LOW`, or the built-in floors), any other repository's risk tiers, or the `## Low` and `## High` path lists.

## Plan

Decided 2026-12-08 (maintainer, /quest-run): ✅ behavior changes high, tests/docs-only low (rejected: everything high; keep `RISK.md` as is). ✅ keep behavior-preserving `packages/cli/**`/`scripts/**` refactors low (rejected: make them high too). The maintainer kept `assets/` high: "assets are high risk, keep it that way. This entire repo should be high risk because of the blast radius."

Decided 2026-12-08 (maintainer, /quest-run): ✅ rate both this repository's own agent instructions (`AGENTS.md`, `CONTRIBUTING.md`) and its behavior-changing CI/check scripts `high`, because the whole repository should be high risk for its blast radius (rejected: instructions `medium` with check scripts `high`; both `medium`).

- Rewrite `RISK.md`'s prose: replace "Everything else that changes behavior is medium, which is most changes" with high, so a new or changed command or option, a bug fix, an additive export or field, a dependency or pin bump, an edit to this repository's own `AGENTS.md` or `CONTRIBUTING.md`, and a change to what its CI or check scripts do all rate `high`. Drop the medium-only reasoning (the three "A change is high when…" cases fold into the general rule; keep their concrete examples where they still help the classifier). Keep the Low paragraph and the `## Low` / `## High` lists unchanged.
- State that the `## Low` patterns admit a low change only when it leaves behavior unchanged, as they say today, so a behavior change under `packages/cli/**` or `scripts/**` still rates `high`.
- `RISK.md` is in `ALWAYS_HIGH`, so this PR is itself `high` and needs the maintainer's pick.
- [kixel-ai/quest#1558](https://github.com/kixel-ai/quest/pull/1558)'s built-in `medium` floor for agent-instruction edits (`**/AGENTS.md`, `**/CLAUDE.md`, `**/REVIEW.md`, `**/SKILL.md`, and `.claude/`/`.agents/` rules and skills, in every repository) stays (the maintainer kept it) and is independent of this change: it sets a floor, and `RISK.md` lifts behavior above it. It does not cover `CONTRIBUTING.md`, so `RISK.md` names that file explicitly.
- Verify by classifying a sample of recently merged PRs with `quest review`'s classifier against the new `RISK.md` (behavior changes and own `AGENTS.md`/`CONTRIBUTING.md` or check-script edits `high`, tests/docs/plan removals `low`), recording the sample and results in the PR's `## Validation`.

## Related

- [Caused by lines carry a severity](/quest/m1/caused-by-severity.md) - would measure whether the wider high tier catches more culprits
- [Enforce a built-in medium review floor for agent-instruction changes](/quest/m1/risk-instruction-medium-floor.md) - the independent built-in floor
