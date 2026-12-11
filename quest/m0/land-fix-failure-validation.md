# [XS] Truncate over-long land fixer failure signatures instead of aborting the requeue

## Goal

`packages/cli/src/land-fix.ts`'s fixer-result validation truncates a `failure` signature over `FAILURE_LIMIT` (200 characters) instead of throwing, and every remaining `invalid fixer failure` error names the rejected value and the reason, so one long test name with its file or error prefix no longer crashes the land fixer and aborts the requeue.

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ truncate over-long signatures and print the rejected value and reason on any other rejection (rejected: keep throwing on length).

- Evidence: on https://github.com/kixel-ai/quest/pull/1833 the land fixer crashed (`fixer crashed (exit 1)`, [comment](https://github.com/kixel-ai/quest/pull/1833#issuecomment-7633327529)) with `invalid fixer failure`. The failing test's full name alone is about 145 characters, so a file or error prefix exceeds the 200-character limit at `land-fix.ts:209-216`.
- Truncate after `signature()` normalizes the value, which already collapses whitespace and newlines, so the stored signature stays comparable across rounds. Keep rejecting a non-string, empty, or non-whitespace control-character value, with the value (quoted, itself truncated) and the reason in the error.
