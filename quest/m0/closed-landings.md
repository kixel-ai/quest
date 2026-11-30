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

- Read the queue's `quest land: landed <commit>` comment on a closed unmerged
  PR beside `merged_at`. The queue posts it through its GitHub App, so verify
  that App's identity explicitly; `canPush` in `packages/core/src/github/signals.ts`
  rejects bots and would reject the genuine comment.
- Bind the marker to the head that landed: the queue posts it before checking
  whether the author pushed again (`packages/web/src/queue.ts`), so add the
  tested head to the marker and count the PR as landed only when its head is
  that SHA or the landed commit, and the commit is reachable from the base.
- Share one helper between `quest start`'s closed-PR lookup and the saved-PR
  check in `quest review`/`quest advise`, so the three agree on "landed".
- Test with a closed unmerged PR carrying the App's landing comment at the
  landed head (landed), the same comment from someone else (not landed), and
  the App's comment with a head pushed after it (not landed).
