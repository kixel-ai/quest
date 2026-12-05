# [M] Keep routine Quest reads within GitHub quota

## Goal

Routine Quest reads and waits leave enough GitHub quota for reviews, merges, and other writes across hosts.

## Plan

The incident counted roughly 6,400 Quest transport attempts on the personal token across hosts during the exhausted hour. `github-requests.ts` counts attempts, including requests that may receive an uncharged 304. Use command and operation totals to identify the costly read path, then compare with charged reads. Start with the direct CLI and long-lived waits, reviews, and merge commands. Use existing Worker spend counters while `/forge` is live.

This release blocker can start before Worker retirement. Exhausting the shared token interrupted live reviews and merges. Fix the measured high-volume path that survives cutover. The [payload-only webhook](https://github.com/kixel-ai/quest/pull/1259) moved state ingestion off expensive index refreshes, and Worker retirement removes `/forge`. Keep authorization reads fresh. Compare the same multi-caller workload before and after and keep the results tied to charged requests.

Measured 2026-12-03 on desktop with `QUEST_FORGE=github` (the path that survives cutover): the per-host counter counts every attempt, but most of a warm command's REST reads are ETag 304s, which GitHub does not charge. `quest status` made 6 REST reads, all 304, and 4 charged GraphQL queries (`repository.pullRequest` with `author.baseRef`, `labels`, `commits.pageInfo`, and `commits.nodes`), and read the same collaborator permission 3 times; a `quest wait` setup plus one poll made 6 charged REST reads, about 12 free 304s, and 3 charged GraphQL queries. The incident hour's ~6,400 attempts therefore overstate charged reads by an unknown share, and no host recorded routes then. Each route line now ends with its status and charged resource (`200 core`, `304 core`), a GraphQL query's points by GitHub's published formula (`200 graphql 3`), ` refused` on a rate-limit refusal, or `error` without an answer; a named GraphQL operation is keyed by its name, otherwise by its first three nested fields. An hour of the hosts' `.routes` files then ranks routes by the points they spent per quota bucket (a REST read is one): `awk -F'\t' '$3 !~ /^304 |refused$|^error$/ { split($3, c, " "); spent[c[2] "\t" $1 "\t" $2] += c[3] == "" ? 1 : c[3] } END { for (k in spent) print spent[k] "\t" k }' <hour>.routes | sort -rn`. Read the routes of the bucket that ran out, since cutting the other bucket's reads leaves its headroom unchanged: the one the hour's `/quota` samples show exhausted or, when the hourly samples miss an exhaustion that reset between them, the one its `refused` rows name (`grep -c 'core refused$'` and `grep -c 'graphql refused$'`).

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the quota work. Measure charged reads and fix the dominant caller that survives cutover, because quota exhaustion blocked reviews and merges. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

Decided 2026-12-03 (maintainer, /quest-run): ✅ land kixel-ai/quest#1312's per-attempt charge column and keep this quest open; once hosts run it through a busy hour, the next PR fixes whichever charged route dominates the tally, then compares the same workload's charged reads before and after. (Rejected: fold `quest status`'s four GraphQL queries into one now, without measuring first.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1312#issuecomment-7381969802)

Measured 2026-12-05 after kixel-ai/quest#1312 (agent hosts on 8dcdd4a, except the Windows host on 0.34.1, which predates it and posts no `/quota` samples): no bucket ran out. Over the 40 hours of `/quota` samples since 2026-12-03T15:00Z, core peaked at 3,639 of 5,000 (2026-12-05T04:00Z) and GraphQL at 848 of 5,000, and no host's `.routes` has a `refused` row; the last exhaustion is the incident hour itself (core 5,000 of 5,000 at 2026-12-03T01:00Z). In the core peak hour, the tally gives Quest's charged core reads as desktop 109 (top: `status` `GET /repos/:o/:r/git/trees/:sha`, 20), mini 15, fedora 13, nixos 2, kixtop 1, plus at most 137 attempts on the Windows host: about 280 of the 3,639 used, so callers outside Quest's counter (such as `gh` and other tools on the same token) spent the rest. The busiest hour for Quest itself, 2026-12-05T05:00Z, spent 1,382 GraphQL points across hosts, 1,339 on one Linux host from `quest status` (`repository.pullRequest.author` 336, `ReviewTiers` 168, `HoldOwnership` 168, `repository.pullRequest.commits` 167, about 168 runs) and `quest wait` polls (`viewer`, `repository.pullRequest.reactions`, and `repository.pullRequest.headRepository`, 164 each), with core at 111 (1,004 of its REST reads were free 304s); the other hosts spent under 75 core and 30 GraphQL points each. Lines a process started before the update wrote without a charge column are left out.

## Waiting

- Maintainer: Since kixel-ai/quest#1312 landed, no hour exhausted a GitHub bucket (40 hours sampled; core peaked at 3,639/5,000, GraphQL at 848/5,000), and Quest's own charged reads were about 280 of the 3,639 core used in the peak hour. The top Quest route is `quest status` plus `quest wait` GraphQL on one host (1,339 of 5,000 points in its worst hour). What should this quest do?
  - Delete the quest and close #1300 (Recommended) - routine Quest reads already fit the quota with wide headroom, and the core load that came close is mostly from outside Quest, so a Quest fix would not protect reviews and merges; reopen with fresh `.routes` data if a bucket runs out again
  - Fold `quest status`'s four GraphQL queries and `quest wait`'s three per poll into one query each now - cuts the top Quest route by roughly 3-4x, but that bucket never passed 17%
  - Keep waiting for an hour that exhausts a bucket, then tally it - the plan's original trigger, which may never fire while Quest stays this small a share

## Closes

- [#1300](https://github.com/kixel-ai/quest/issues/1300)

## Related

- [Retire the legacy Worker](/quest/m0/visibility/retire-cf-worker.md) - removes the shared proxy.
