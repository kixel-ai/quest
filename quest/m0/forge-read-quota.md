# [M] Keep routine Quest reads within GitHub quota

## Goal

Routine Quest reads and waits leave enough GitHub quota for reviews, merges, and other writes across hosts.

## Plan

The incident counted roughly 6,400 Quest transport attempts on the personal token across hosts during the exhausted hour. `github-requests.ts` counts attempts, including requests that may receive an uncharged 304. Use command and operation totals to identify the costly read path, then compare with charged reads. Start with the direct CLI and long-lived waits, reviews, and merge commands. Use existing Worker spend counters while `/forge` is live.

This release blocker can start before Worker retirement. Exhausting the shared token interrupted live reviews and merges. Fix the measured high-volume path that survives cutover. The [payload-only webhook](https://github.com/kixel-ai/quest/pull/1259) moved state ingestion off expensive index refreshes, and Worker retirement removes `/forge`. Keep authorization reads fresh. Compare the same multi-caller workload before and after and keep the results tied to charged requests.

Measured 2026-12-03 on desktop with `QUEST_FORGE=github` (the path that survives cutover): the per-host counter counts every attempt, but most of a warm command's REST reads are ETag 304s, which GitHub does not charge. `quest status` made 6 REST reads, all 304, and 4 charged GraphQL queries (`repository.pullRequest` with `author.baseRef`, `labels`, `commits.pageInfo`, and `commits.nodes`), and read the same collaborator permission 3 times; a `quest wait` setup plus one poll made 6 charged REST reads, about 12 free 304s, and 3 charged GraphQL queries. The incident hour's ~6,400 attempts therefore overstate charged reads by an unknown share, and no host recorded routes then. Each route line now ends with its status and charged resource (`200 core`, `304 core`, `200 graphql`, `error`), so an hour of the hosts' `.routes` files names the charged culprit: `cut -f1,2,3 <hour>.routes | grep -v '\t304 ' | sort | uniq -c | sort -rn`.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the quota work. Measure charged reads and fix the dominant caller that survives cutover, because quota exhaustion blocked reviews and merges. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Waiting

- Maintainer: The incident hour has no route data, and its attempt counts include free 304s, so no charged culprit is measured yet; how should this quest proceed?
  - Land the charge accounting, then measure (Recommended) - land kixel-ai/quest#1312's per-attempt charge column, keep this quest open for the fix, and fix the dominant charged route once hosts run it through a busy hour
  - Fold status's GraphQL reads now - merge `quest status`'s four GraphQL queries into one without measuring, the likely post-cutover cost since every status then reads GitHub
- Maintainer (action): After kixel-ai/quest#1312 lands, update `quest` on every host, then after a busy hour run the `.routes` tally above on each host's `~/.local/state/quest/github-requests/<hour>.routes` and record the top charged command and route here

## Closes

- [#1300](https://github.com/kixel-ai/quest/issues/1300)

## Related

- [Retire the legacy Worker](/quest/m0/visibility/retire-cf-worker.md) - removes the shared proxy.
