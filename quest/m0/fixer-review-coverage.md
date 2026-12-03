# [S] Explain and verify the land fixer’s review coverage decision

## Goal

A fixer evaluating a reviewed head identifies the attestation that governed its decision and correctly handles successive failure and success statuses.

## Plan

The report records a later successful pick of the same SHA. It does not identify the exact status, base, signer and risk-file version visible to the fixer on its first read. `unreviewedHigh()` uses GitHub’s latest review context per commit and checks the writer, covered diff and current risk file. Capture or replay those inputs through the fixer’s reader and identify the precise reason for exclusion. If the reader discards a valid current status, fix the condition and replay the same inputs through the landing gate. Cover failure followed by success and success followed by failure. Preserve failure-first publication while a review is unstored. The [writer PR](https://github.com/kixel-ai/quest/pull/1256) clarifies that interim description. A local record alone cannot establish forge coverage.

## Waiting

- Maintainer: Should Quest investigate why the fixer stopped a head reported to have a passing review? [1270](https://github.com/kixel-ai/quest/issues/1270)
  - Plan a fixer diagnosis (Recommended) - The gate checks writer, diff, risk file and verdict. Showing which input disqualified the head lets a real stale-read or coverage defect be fixed without weakening the gate.
  - Close pending stronger evidence - The status history alone does not establish that its signer, base and risk file met the gate at the time.

## Closes

- [#1270](https://github.com/kixel-ai/quest/issues/1270)
