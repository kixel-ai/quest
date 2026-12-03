# [M] Require readable change input before completing a review seat

## Goal

A shell-less reviewer can inspect text changes beside binary files, and a seat that could not read its input retains its full unreviewed range.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the unreadable-input report](https://github.com/kixel-ai/quest/issues/1263). The seat advanced past changes it could not read, so this holds release until a failed read preserves the range.

The shell-less export's `--text` diff mixes raw binary bytes with source hunks. Keep forced-text hunks and the empty attribute source. Present the changes in a readable form that preserves added and removed lines for every source file, including files Git detects as binary. A binary summary may point to the full readable diff for that path. If the export cannot present a required hunk, fail the seat and retain its range.

Exercise a PNG alongside a source file containing a NUL byte. Verify through the shell-less seat's input that the changed paths and both the removed and added source lines are readable, regardless of candidate attributes.

`verdict()` currently accepts a zero-score reply even if its rationale says the input was unreadable. Use an explicit seat failure when required input could not be read. Prefer a harness's read outcome where it is available. Exercise an unreadable range with an otherwise valid reply and check that the next usable seat or session receives the full range. A completed review can still score zero.

## Closes

- [#1263](https://github.com/kixel-ai/quest/issues/1263)
