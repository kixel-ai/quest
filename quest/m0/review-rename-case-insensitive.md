# [XS] Fix the instruction rename test on case-insensitive volumes

## Goal

The `review-rounds` test for a rename out of agent instructions exercises the risk floor on both case-sensitive and case-insensitive volumes.

## Plan

Use a destination that cannot collide with an existing fixture path by case. On `origin/main`, the `git mv AGENTS.md docs/agents.md` fixture fails with `destination exists` on case-insensitive macOS before it reaches the review, as reproduced while validating [the writer query fallback](https://github.com/kixel-ai/quest/pull/1761).
