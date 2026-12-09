# [M] Drop follow-up keep/drop and decision settling from the merge card

## Goal

The kixel.quest merge card no longer asks Keep/Drop for quests a PR's `## Follow-ups` links, no longer pushes answers to their `Maintainer:` decisions at a Merge tap, and no longer refuses Merge on fork PRs or missing links because of them. Under the in-PR follow-up rules (https://github.com/kixel-ai/quest/pull/1668), follow-up quests land with their `## Waiting` decisions open, and `## Follow-ups` never gates a pick.

## Plan

- Delete the follow-up read and tap path: `linked` in `packages/web/src/review.ts`, `#followUps`/`#readFollowUps` and the answer push in `packages/web/src/repository.ts`, `FollowUp`/`FollowUps`/`asked`/`followUpAnswers` and the Merge refusal in `packages/web/src/cards.ts`, `settle`'s follow-up answers in `packages/web/src/decisions.ts`, `FollowUpField` in `packages/web/src/ui/merge-card.tsx`, the `follow-ups:<n>` storage, and the `card_answers` table (after moving the review-record check in `cards.ts` that reads it), with their tests. Pre-production: drop the schema directly.
- The rules already name added quests in `## Follow-ups` by inline-code path, so the card stops firing on new PRs before this lands. Once it lands, no format constraint is needed and that rule in `assets/AGENTS.md` can go back to plain links.
