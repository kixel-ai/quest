# [M] Recover flagged decisions after losing the review checkout

## Goal

A fresh checkout can recover every flagged choice and its reviewer seats if the original checkout disappears after publishing a decision hold but before handing off the list. In [the decision gate](https://github.com/kixel-ai/quest/pull/2081#issuecomment-7707291045), the status preserves the hold alone. Rerunning reviewers can miss choices from earlier rounds.

## Plan

Decided 2026-12-14 (maintainer, `/quest-run` after [kixel-ai/quest#2109](https://github.com/kixel-ai/quest/pull/2109) review showed GitHub's Check Runs API requires a GitHub App installation token that `quest review` lacks): ✅ Store the complete flagged-decision list and reviewer seats in `packages/server` (existing review ingest / ClickHouse) using existing writer ingest credentials, keeping private repositories private while the GitHub commit status remains the hold signal (rejected: writer-authenticated GitHub check run; proxying check runs through `packages/server`'s GitHub App with `checks: write`; separate private storage archive).

Preserve the writer PR's `## Review` handoff and the contributor review comment or summary. Align the persisted payload with [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md)'s structured `ReviewRun.decisions` wire shape (observing `server-skew` expand-before-contract rollout), and ensure flagged-decision records persist synchronously before `quest review` returns when publishing a decision hold—even after [slim-review-and-status.md](/quest/m1/slim-quest/slim-review-and-status.md) moves routine review uploads async. Keep the hold when recovery fails and report an incomplete list explicitly. Test checkout loss between attestation and handoff with different choices across rounds, including a carry. Never automatically post a public comment for each list.

## Related

- [Expand server schema and dashboard for auto-merge vs Ask-first outcomes](/quest/m1/insight/auto-merge-outcomes.md) - shares structured `ReviewRun.decisions` schema in `packages/core` and `packages/server`
- [Slim quest review status attestation, move ingest preflight async, and delete --carry](/quest/m1/slim-quest/slim-review-and-status.md) - async review upload must still persist flagged decisions before returning on a decision hold
