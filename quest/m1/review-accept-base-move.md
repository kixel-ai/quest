# [S] Accept unchanged findings directly after merging the base

## Goal

Let a maintainer accept a reviewed change after merging the base without spending another round when the change and review context still match.

## Plan

The [2026-12-13 ruling](https://github.com/kixel-ai/quest/pull/2014#issuecomment-7679908904) and [clarification](https://github.com/kixel-ai/quest/pull/2014#issuecomment-7679986820) supersede the 2026-12-12 plan. ✅ Attest the merged head directly during `quest review --accept` (rejected saving a ruling for a subsequent review).

Require identical changes on both sides of the diff, matching base instructions, REVIEW.md and PR body, and sufficient review level and seats. Require a contributor's own security pass on the exact head. Refuse mismatches without unlocking or saving a decision. Leave acceptance on an unchanged head alone.

## Closes

- [#1872](https://github.com/kixel-ai/quest/issues/1872)
