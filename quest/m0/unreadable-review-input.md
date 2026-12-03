# [M] Require readable change input before completing a review seat

## Goal

A shell-less reviewer can inspect text changes beside binary files, and a seat that could not read its input retains its full unreviewed range.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the unreadable-input report](https://github.com/kixel-ai/quest/issues/1263). The seat advanced past changes it could not read, so this holds release until a failed read preserves the range.

The shell-less export's `--text` diff includes raw binary bytes in the same file as source hunks. For that export, let Git summarize binaries while keeping each changed path visible and retaining the empty attribute source. Exercise a PNG and a source edit in the same range. A candidate's attributes must still be unable to hide a source hunk.

`verdict()` currently accepts a zero-score reply even if its rationale says the input was unreadable. Use an explicit seat failure when required input could not be read. Prefer a harness's read outcome where it is available. Exercise an unreadable range with an otherwise valid reply and check that the next usable seat or session receives the full range. A completed review can still score zero.

## Closes

- [#1263](https://github.com/kixel-ai/quest/issues/1263)
