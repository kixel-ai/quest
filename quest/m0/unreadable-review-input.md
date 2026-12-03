# [M] Require readable change input before completing a review seat

## Goal

A shell-less reviewer can inspect text changes beside binary files, and a seat that could not read its input retains its full unreviewed range.

## Plan

`exported()` uses the shared `--text` diff flags, which put binary bytes into `diff-1.diff`. `verdict()` validates findings, score and rationale but has no field for unreadable input. Exercise a PNG and a source edit in one range. Keep the binary path visible, preserve controlled attributes and ensure a readable source edit reaches the seat. Exercise a failed read even with a structurally valid reply, then check that the next attempt receives the whole range. A legitimate completed review may still score zero.

## Waiting

- Maintainer: How should a review round handle a seat that cannot read a mixed binary and text patch? [1263](https://github.com/kixel-ai/quest/issues/1263)
  - Plan readable input and fail an unreadable seat (Recommended) - A binary summary keeps the text reviewable. An explicit unreadable-input outcome prevents the resume point advancing after any remaining read failure.
  - Plan only the exporter fix - A smaller patch fixes the known PNG case but another unreadable input can still yield a passing verdict.
  - Close - Avoids changing the seat contract but leaves a reported false pass in the gate.

## Closes

- [#1263](https://github.com/kixel-ai/quest/issues/1263)
