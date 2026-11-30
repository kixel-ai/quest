# [S] A PR the merge queue lands by closing it counts as landed

## Goal

`quest start`, `quest review` and `quest advise` treat a PR the merge queue
landed and then closed, instead of merging, as landed. Today they read only
`merged_at`, which the queue leaves unset when GitHub refuses to move a fork
PR's head or a branch rule blocks it (`packages/web/src/queue.ts`, the closing
path after `#lease`). Such a PR's leftover branch is resumed as unmerged work,
and its saved review state continues for a replacement PR.

## Plan

Decided 2026-11-30 (maintainer, on the review of
[#1065](https://github.com/kixel-ai/quest/pull/1065)): keep this as a
follow-up rather than fix it in that PR, which covers the common path where the
queue's squash leaves `merged_at` set (all eight latest landings did).

- Read the queue's `quest land: landed` comment on a closed unmerged PR, and
  check that a writer on the base posted it (an author check, as the land
  watcher does), beside `merged_at`.
- Share one helper between `quest start`'s closed-PR lookup and the saved-PR
  check in `quest review`/`quest advise`, so the three agree on "landed".
- Test with a closed unmerged PR carrying the landing comment from a writer
  and the same comment from someone else (not landed).
