# [M] Keep routine Quest reads within GitHub quota

## Goal

Routine Quest reads and waits leave enough GitHub quota for reviews, merges, and other writes across hosts.

## Plan

The incident counted roughly 6,400 Quest transport attempts on the personal token across hosts during the exhausted hour. `github-requests.ts` counts attempts, including requests that may receive an uncharged 304. Use command and operation totals to identify the costly read path, then compare with charged reads. Start with the direct CLI and long-lived waits, reviews, and merge commands. Use existing Worker spend counters while `/forge` is live.

This release blocker can start before Worker retirement. Exhausting the shared token interrupted live reviews and merges. Fix the measured high-volume path that survives cutover. The [payload-only webhook](https://github.com/kixel-ai/quest/pull/1259) moved state ingestion off expensive index refreshes, and Worker retirement removes `/forge`. Keep authorization reads fresh. Compare the same multi-caller workload before and after and keep the results tied to charged requests.

Measured 2026-12-03 on desktop with `QUEST_FORGE=github` (the path that survives cutover): the per-host counter counts every attempt, but most of a warm command's REST reads are ETag 304s, which GitHub does not charge. `quest status` made 6 REST reads, all 304, and 4 charged GraphQL queries (`repository.pullRequest` with `author.baseRef`, `labels`, `commits.pageInfo`, and `commits.nodes`), and read the same collaborator permission 3 times; a `quest wait` setup plus one poll made 6 charged REST reads, about 12 free 304s, and 3 charged GraphQL queries. The incident hour's ~6,400 attempts therefore overstate charged reads by an unknown share, and no host recorded routes then. Each route line now ends with its status and charged resource (`200 core`, `304 core`), a GraphQL query's points by GitHub's published formula (`200 graphql 3`), ` refused` on a rate-limit refusal, or `error` without an answer; a named GraphQL operation is keyed by its name, otherwise by its first three nested fields. An hour of the hosts' `.routes` files then ranks routes by the points they spent per quota bucket (a REST read is one): `awk -F'\t' '$3 !~ /^304 |refused$|^error$/ { split($3, c, " "); spent[c[2] "\t" $1 "\t" $2] += c[3] == "" ? 1 : c[3] } END { for (k in spent) print spent[k] "\t" k }' <hour>.routes | sort -rn`. Read the routes of the bucket that ran out, since cutting the other bucket's reads leaves its headroom unchanged: the one the hour's `/quota` samples show exhausted or, when the hourly samples miss an exhaustion that reset between them, the one its `refused` rows name (`grep -c 'core refused$'` and `grep -c 'graphql refused$'`).

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the quota work. Measure charged reads and fix the dominant caller that survives cutover, because quota exhaustion blocked reviews and merges. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

Decided 2026-12-03 (maintainer, /quest-run): ✅ land kixel-ai/quest#1312's per-attempt charge column and keep this quest open; once hosts run it through a busy hour, the next PR fixes whichever charged route dominates the tally, then compares the same workload's charged reads before and after. (Rejected: fold `quest status`'s four GraphQL queries into one now, without measuring first.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1312#issuecomment-7381969802)

## Waiting

- Maintainer (action): After kixel-ai/quest#1312 lands, update `quest` on every host, then after a busy hour run the `.routes` tally above on each host's `~/.local/state/quest/github-requests/<hour>.routes` and record the exhausted bucket's top charged command and route here

## Closes

- [#1300](https://github.com/kixel-ai/quest/issues/1300)

## Related

- [Retire the legacy Worker](/quest/m0/visibility/retire-cf-worker.md) - removes the shared proxy.
