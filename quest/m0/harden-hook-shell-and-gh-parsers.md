# [M] Unify the PreToolUse shell scanner and gh option parser

## Goal

Replace the split `readCommands` and `scan` shell scanners in `@kixel-ai/quest-core/command` with one recursive-descent scanner shared by command extraction, substitutions, backticks, arithmetic, double quotes, and heredocs, and unify the three duplicated `gh` option-parsing loops in `packages/cli/src/quest/github-writes.ts` into one single-pass typed parser preserving Cobra's pre-subcommand flag semantics. Preserve the existing hook bypass regressions while proving the scanner against the shell differential corpus.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close all verified PreToolUse bypasses by unifying the shell scanner and subcommand-typed `gh` parser alongside expanded differential fuzzing. Keeping dual scanner loops was rejected.

Amended 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit of `#3071`): ✅ keep `github-writes.ts` single-pass option-parser unification in this `m0` quest — `#3071` left three duplicated `args` loops (`parseGhArguments`, `ghHasOption`, `ghOptionValues`, with `ghOptionValues` at `github-writes.ts:371-382` already missing the `!GH_SHORT_FLAGS.has(flag) && !ghValueFlag(flag, words)` guard).

- **Unify the scanner in `packages/core/src/command.ts`:**
  - Have recursive substitution parsing return its closing delimiter, remove the second boundary scanner (`scan`/`balanced`/`backtick`), and keep redirection, quote, comment, arithmetic, case, and heredoc handling in the shared descent.
- **Unify `gh` option parsing in `packages/cli/src/quest/github-writes.ts`:**
  - Collapse `parseGhArguments()`, `ghHasOption()`, and `ghOptionValues()` (`github-writes.ts:275-385`) into a single-pass parser producing structured words and typed option values so option-parsing loops cannot drift.
  - Preserve Cobra's `stripFlags`/`argsMinusFirstX` behavior before a subcommand: consume the next word after any non-boolean flag before the subcommand (or deny when ambiguous), so commands like `gh pr -t 5 merge 12` or `gh pr -b LGTM review 5` still resolve `merge`/`review` as `words[1]` and never slip past `ghLandPick` or review guards.
- **Proof & verification:**
  - Compare the old and new scanners on the existing command corpus before deleting the old loop, add regression tests for `gh pr -t 5 merge 12`, `gh pr -b LGTM review 5`, and single-pass `ghOptionValues` parity, and run the real-shell differential suite (`just gate`).
  - Record `#3071` in `## Caused by` (`low` severity — unfinished shell scanner and `gh` parser unification with option-loop drift).

## Related

- [Replace shell prose rules with mechanical hooks and rewrite chained git push](/quest/m0/chained-pin-push-and-sleep-poll-hook.md) - open PR #3044 also extends `packages/core/src/command.ts` and `packages/cli/src/quest/rules.ts`
- [Guard quest branch deletion and worktree removal before they lose work](/quest/m0/guard-branch-and-worktree-cleanup.md) - its guards read commands through the scanner this replaces
