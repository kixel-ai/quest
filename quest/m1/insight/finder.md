# [XS] Refuse ## Caused by lines without severity in quest land

## Goal

Once agent hosts run a `quest` release carrying the `severity` wording from [kixel-ai/quest#1734](https://github.com/kixel-ai/quest/pull/1734), `packages/core/src/core/caused.ts` (`refused()`) refuses any `## Caused by` line naming a culprit without a valid `severity` (naming the line and how to fix it), so `quest land` rejects unrated breakages before building a candidate.

Non-goals: `## Caused by` parsing, finder/reviewer-name enforcement, webhook indexing, or the guide's `## Pull requests` severity/replaces wording (all already shipped on `main`); historical backfill classification (dropped 2026-11-29); or target-branch `flake.lock` rev inspection shims.

## Plan

Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ simplify to `[XS]` enforcing `line.severity === null` directly in `packages/core/src/core/caused.ts` once the `## Waiting` CLI rollout clears, dropping the `flake.lock` target-branch rev inspection shim (rejected: inspecting each PR's target branch `flake.lock`, since agents read `quest context` from the host's installed `quest` and pre-production rules skip transition shims).

- In `packages/core/src/core/caused.ts`, extend `refused()` (whose hint already mentions `severity`) to reject any culprit line where `line.severity === null`.
- Tests: update `test/caused.test.ts` and `test/land.test.ts` to verify a `## Caused by` line missing `severity` is refused with an actionable hint while valid severities pass.

## Waiting

- CLI rollout: the guide's `## Caused by` format in `assets/AGENTS.md`'s `## Pull requests` section (`quest context pr`) names a severity and a replaced fix, as `(found by check; severity medium; replaces <PR URL>)`, as of [kixel-ai/quest#1734](https://github.com/kixel-ai/quest/pull/1734). Check that a `quest` release carries both fields and that host configuration pins it, so the `quest` installed on agent hosts gives authors the wording before `quest land` refuses lines without a severity.
