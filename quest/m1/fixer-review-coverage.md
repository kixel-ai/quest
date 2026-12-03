# [S] Explain and verify the land fixer’s review coverage decision

## Goal

A fixer that hands back a high-risk head explains which review evidence it saw and why it failed to cover the pick.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the fixer diagnostic](https://github.com/kixel-ai/quest/issues/1270). The handback showed a passing status on the exact head, so expose the gate’s reason for excluding it and preserve the gate while verifying the discrepancy.

The handback included a successful status for the exact head in its check summary. The gate separately reads GraphQL's latest context, verifies the signer and diff, and compares the current risk file. Today's REST history cannot reconstruct those reads at handback time.

Start with the existing `countedReview()` diagnostics and report the relevant exclusion through `unreviewedHigh()`. Distinguish a context missing from the gate's listing, a failing verdict, and a mismatched signer, base or risk file. Exercise the fixer with a newer success over a failure and a newer failure over a success. Change which attestation counts only if replay identifies a valid status the gate rejected. Preserve failure-first publication while a review is unstored. The [status writer PR](https://github.com/kixel-ai/quest/pull/1256) clarifies the interim description.

## Closes

- [#1270](https://github.com/kixel-ai/quest/issues/1270)
