# [XS] Drop what merge cards kept for follow-up answers once that code is deployed

## Goal

D1 no longer holds `card_answers` or `pulls.follow_ups`, and the Worker's Merge route no longer sends the empty `answered` list on a tap. https://github.com/kixel-ai/quest/pull/1698 stopped every Worker read and write of these and dropped them from each repository's object, but `packages/web/migrations/AGENTS.md` allows the D1 drop only in a later PR, once a successful `deploy` run on `main` shipped that code, and `scripts/check-skew.ts` needs the Worker to keep sending `answered` until no object runs the code that reads it.

## Plan

- Add `packages/web/migrations/0050_drop_card_answers.sql` (or the next free number): `ALTER TABLE pulls DROP COLUMN follow_ups;` and `DROP TABLE card_answers;`, with a comment saying no Worker reads them.
- Remove `answered: []` from the tap in `packages/web/src/index.tsx`'s Merge route.
- Link the successful `deploy` run on `main` that shipped https://github.com/kixel-ai/quest/pull/1698 in the PR's `## Validation`.

## Waiting

- kixel-ai/quest: a successful `deploy` workflow run on `main` that includes https://github.com/kixel-ai/quest/pull/1698's merge commit; check with `gh run list -R kixel-ai/quest --workflow deploy --branch main --status success`.
