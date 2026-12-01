# [M] Late review threads hold the merge

## Goal

`quest merge` refuses to queue a head while it has an unresolved review thread posted after that head's counting review, from any reviewer, required or optional, so a reviewer's late comments are read before landing, even where the base doesn't require conversation resolution.

Non-goal: making every repository require conversation resolution.

## Plan

Why: on 2026-12-01 a session queued [kixel-ai/rind#1260](https://github.com/kixel-ai/rind/pull/1260) (high risk) at 10:10:30Z, 2 seconds after CodeRabbit posted two new review threads on that head. rind's `main` doesn't require conversation resolution, and `quest merge` holds only findings from online reviewers whose check the base requires, so it landed with both unread.

Decided 2026-12-01 (maintainer, `/quest-plan`):

- Goal? ✅ Hold landing on late unresolved threads even where the base doesn't require conversation resolution (rejected: making every repository require it; drop).
- Refuse or warn? ✅ Refuse (rejected: warn, don't refuse, which an unattended session reads past).

This reverses the rule in `packages/core/src/github/signals.ts` that an optional reviewer's findings "are suggestions and hold nothing", and `assets/context/pr.md`'s "Optional reviewers hold landing only via unresolved threads when the base requires conversation resolution", for threads posted after the counting review. Threads posted before it stay as they are.

Guidance:

- Add the late thread as a signal kind in `readSignals`, so `quest merge` (`unsignaled` in `packages/cli/src/hold.ts`, which already re-reads just before submitting), `quest land`'s landing step (`packages/cli/src/land.ts`, `land-watch.ts`), and `quest status`'s `signal` lines agree; the queue then also drops a head that gains one while queued, as `unanswered_signal`.
- The cutoff is the `createdAt` of the `quest review` status `countedReview` (`packages/core/src/github/review-trust.ts`) counts for the head, whether `current` or `diff-identical`. A thread is late when any of its comments is newer than that, so a reviewer's late reply in an older unresolved thread holds too.
- Only GitHub's resolution clears it, matching `pr.md`'s "reply and resolve threads you fix or refute"; a writer's reply alone does not, unlike a required reviewer's finding. The refusal names each thread's URL and says to resolve it.
- Update `quest merge --help`, `README.md`, `assets/skills/merge.md`'s landability line, `assets/context/pr.md`, and the `signals.ts` header; this quest authorizes those edits.
- Tests: a thread posted after the counting status holds on a base without conversation resolution; resolving it clears it; one posted before the counting status doesn't hold; a late reply in an old unresolved thread holds; a thread arriving between the first read and the submit refuses.

## Waiting

- Maintainer: What cutoff applies when the head has no counting review? `quest merge` lands a low or medium head with no `quest review` status today (`unreviewedHigh` only gates high heads), so "after the counting review" has no time to compare against.
  - Every unresolved thread holds (Recommended) - no review read any of them, so this fails closed and keeps the Goal's intent; a PR landed without review must resolve each thread first.
  - Threads after the head's commit - like a `Maintainer decision` comment, only threads posted after the head was pushed hold; older threads on earlier heads pass unread.
  - None holds - today's behavior for an unreviewed head; leaves the incident's gap open wherever no review ran.

## Related

- [Refuse out-of-run merges under afk](/quest/m0/delegated-authority/afk-merge-scope.md) - the same incident's merge-scope gap
- [Mistake audit](/quest/m0/mistake-audit.md) - counts "merged past an open signal" escapes, the class this narrows
