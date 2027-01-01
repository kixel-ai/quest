# [S] Close agent_rules gaps for hook wrappers, cmd parser, prompt/skill builders, and PR body policy

## Goal

Add the missing hook, command-parsing, reviewer-prompt, skill-composition, and PR-body decision-write policy modules to `INSTRUCTIONS` in `packages/core/src/paths.ts` so autonomous PRs on `[repo] decisions = "orchestrator"` bases cannot modify shell-unwrapping, reviewer-prompt, or decision-settlement enforcement without a maintainer `--pick`.

Non-goals: changing how `instructionHits()` matches globs or refactoring `wrappers.ts`/`prompt.ts` beyond extracting PR-body policy guards.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit of `#3001`/`#3013`): ✅ close the remaining `agent_rules` enforcement loopholes in `packages/core/src/paths.ts` immediately as an `m0` quest (rejected: leaving `wrappers.ts`, `cmd.ts`, `command-input.ts`, `review/prompt.ts`, `quest/skills.ts`, and `pr-body.ts`'s `maySettle`/`validatePrBodyWrite` guards unprotected under `decisions = "orchestrator"`).

- **Extract PR-body policy guards (`packages/core/src/pr-body-policy.ts`):**
  - Extract `maySettle()` and `validatePrBodyWrite()` from `packages/core/src/pr-body.ts` into a small dedicated policy module `packages/core/src/pr-body-policy.ts` (matching `#3013`'s extraction of `manifest-decisions.ts` and `land-gates.ts`), re-exporting from `pr-body.ts` so callers stay unchanged while keeping `pr-body.ts` formatting edits out of `agent_rules`.
- **Extend `INSTRUCTIONS` (`packages/core/src/paths.ts:116-148`):**
  - Add:
    - `packages/core/src/wrappers.ts` (editing `unwrap()` or `shellScript()` bypasses every shell rule in `rules.ts`),
    - `packages/core/src/cmd.ts` (Windows `cmd /c` parser),
    - `packages/core/src/pr-body-policy.ts` (`maySettle()` and `validatePrBodyWrite()` guarding `Maintainer:` / `AFK (unsure):` settlement rules),
    - `packages/cli/src/quest/command-input.ts` (stdin/file reader for `gh` rules),
    - `packages/cli/src/review/prompt.ts` (reviewer system prompt and `askFirst` instructions),
    - `packages/cli/src/quest/skills.ts` (skill composition and rendering).
- **Tests (`packages/core/test/paths.test.ts`):**
  - Deduplicate the repeated `"packages/core/src/pr-policy.ts"` entry at lines 112 and 122.
  - Assert that `instructionHits()` flags all six newly added paths.
- **Governance & verification:**
  - Editing `packages/core/src/paths.ts` matches `agent_rules`, so expect a maintainer `--pick` when landing.
  - Record `#3013` in `## Caused by` (`high` severity — live self-modification gap under `decisions = "orchestrator"`).
  - Run `just gate`.
