# [M] Recover flagged decisions after losing the review checkout

## Goal

A fresh checkout can recover every flagged choice and its reviewer seats if the original checkout disappears after publishing a decision hold but before handing off the list. In [the decision gate](https://github.com/kixel-ai/quest/pull/2081#issuecomment-7707291045), the status preserves the hold alone. Rerunning reviewers can miss choices from earlier rounds.

## Plan

Preserve the writer PR's `## Review` handoff and the contributor review comment or summary. Keep the hold when recovery fails and report an incomplete list explicitly. Test checkout loss between attestation and handoff with different choices across rounds, including a carry. Never automatically post a public comment for each list.

## Waiting

- Maintainer: Where should the complete list survive checkout loss before handoff?
  - Attach it to a writer-authenticated GitHub check run (Recommended) - keeps the record on the forge, but requires Checks write access and publishes the list.
  - Store it in a private shared review archive - avoids public disclosure, but requires separate access controls and retention.
