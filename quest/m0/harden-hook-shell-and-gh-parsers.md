# [M] Unify the PreToolUse shell scanner

## Goal

Replace the split `readCommands` and `scan` shell scanners in `@kixel-ai/quest-core/command` with one recursive-descent scanner shared by command extraction, substitutions, backticks, arithmetic, double quotes, and heredocs. Preserve the existing hook bypass regressions while proving the scanner against the shell differential corpus.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close all verified PreToolUse bypasses by unifying the shell scanner and subcommand-typed `gh` parser alongside expanded differential fuzzing. Keeping dual scanner loops was rejected.

- **Unify the scanner in `packages/core/src/command.ts`.** Have recursive substitution parsing return its closing delimiter, remove the second boundary scanner, and keep redirection, quote, comment, arithmetic, case, and heredoc handling in the shared descent.
- **Proof.** Compare the old and new scanners on the existing command corpus before deleting the old loop, then retain regression tests and run the real-shell differential suite.
