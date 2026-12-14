# [M] Recover flagged decisions after losing the review checkout

## Goal

A fresh checkout can recover every flagged choice and its reviewer seats if the original checkout disappears after publishing a decision hold but before handing off the list. In [the decision gate](https://github.com/kixel-ai/quest/pull/2081#issuecomment-7707291045), the status preserves the hold alone. Rerunning reviewers can miss choices from earlier rounds.

## Plan

Decided 2026-12-14 (maintainer, `/quest-run`): ✅ Attach the complete list of flagged choices and reviewer seats to a writer-authenticated GitHub check run so a fresh checkout can recover it on the forge without separate storage infrastructure (rejected: Store it in a private shared review archive).

Preserve the writer PR's `## Review` handoff and the contributor review comment or summary. Keep the hold when recovery fails and report an incomplete list explicitly. Test checkout loss between attestation and handoff with different choices across rounds, including a carry. Never automatically post a public comment for each list.
