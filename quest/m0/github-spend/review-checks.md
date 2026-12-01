# [S] Admit review permission checks without a per-sender cap

## Goal

A review upload's membership and push-access checks are admitted like the Worker's own membership reads, into the slice of each installation's limit kept for them, with no per-sender hourly budget, so a busy hour of `quest review` never answers 503 while the installation has room.

## Plan

Decided 2026-11-30 (maintainer, reopened after the plan's first review): ✅ keep the checks on the installation token and drop the per-sender review budget for them (rejected: each person's own user token, whose shared hourly limit agents drain; see the [epic](/quest/m0/github-spend/README.md)).

Today `charged(env, { asker, review: true, members? }, …)` admits review checks against `REVIEW_RESERVE` (push access) or `MEMBERS_RESERVE` (membership) and a per-sender budget of `REVIEW_SENDER_SHARE` of the limit, 50 points an hour on a 5,000 limit. A spent budget throws `Refused`, which `reread` and `retryForOwners` turn into a 503 lasting until the next clock hour.

- Charge `lookup` under the ordinary `members` caller for review uploads too, so membership reads alone enter the members slice. Charge `pushAccess` (`packages/web/src/review-posts.ts`) as an ordinary Worker caller, which stays above `MEMBERS_RESERVE`, so review traffic can never spend the slice that sign-ins and bearer checks need.
- Delete what only served the cap: `REVIEW_RESERVE`, `REVIEW_SENDER_SHARE`, `review_points` and `reviewCharged` in the gate, `Refused`'s `budget` reason, the `review` and `members` fields of `Asker`, `ReviewCheck` and `ReviewMembership`, `Tokens.reviewMembership` with its optional-binding shim and README handoff step 5, and [members-rollout-skew](/quest/m0/members-rollout-skew.md) if still open.
- Keep the owner-scoped 503: when the installation of an upload's target owner refused the membership read and the sender holds no current row there, the upload answers 503 with that window's reset, never a 404. The ordinary membership reader keeps the refused accounts and their reset delays for this, in place of `retryForOwners`'s review-only list; the regression test in `packages/web/test/cards.test.ts` (a refused owner returns its delay without a cached membership) keeps passing.
- Carry the gate's delay to `Retry-After`: a push-access read refused at the reserve comes back as a 403 whose `x-ratelimit-reset` the GitHub client (`packages/web/src/github.ts`) drops today, so `/reviews` answers the default delay; surface the reset so the upload waits until the window resets.
- Uploads come only from organization members' `quest login` tokens. After [#1145](https://github.com/kixel-ai/quest/pull/1145), a membership read stands 15 minutes, so a sender costs at most one push-access read per governing repository per upload. Agent: push access stays fresh on every upload, since it alone lets a run govern.
- [#1104](https://github.com/kixel-ai/quest/pull/1104) changes the membership backoff in the same files; whichever lands second reconciles them.

Tests: with a sender's former review budget spent, governing uploads keep succeeding; with the installation down to `MEMBERS_RESERVE`, push-access checks are refused (503 with the window's reset) while membership reads are still admitted; a sender who lost push access posts telemetry only.

Verify in production: a day after deploy, no review upload answered 503 while its installation had room, read from Workers logs and `github_windows`.
