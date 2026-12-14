# [S] Keep queue repairs off contributor branches after takeover

## Goal

Ensure quest-land hands back repairs on a taken-over contributor PR instead of publishing a new head on the original branch. Keep normal writer-owned replacement repairs and exact-head clearance checks intact.

## Plan

[The takeover workflow](https://github.com/kixel-ai/quest/pull/2091) moves edits to a writer-owned replacement. In `packages/land/src/land-recovery.ts`, a takeover comment plus clearance still permits regeneration, and a conflict repair can reach `publishHead` without checking takeover. Cover both paths with queue tests and point the handback at the replacement workflow.
