# Keep people's work off the installations' GitHub budget

## Goal

No Kixel Quest installation reaches GitHub's hourly REST limit on a busy day, and nothing a person does through Kixel Quest (signing in, a `/forge` read, a review upload) depends on what an installation has left: people's GitHub reads go on their own user access token, and the Worker's own repeat reads are free or skipped.

Non-goals: the reconcile's and webhook index's check-run, status, and compare reads, which [reconcile-reads](/quest/m0/reconcile-reads.md) and [webhook-spend-after-deploy](/quest/m0/webhook-spend-after-deploy.md) measure and cut; the [GitHub API proxy](/quest/m0/github-proxy.md); a larger GitHub plan or a second App.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` after the review-upload outage): ✅ cover the unowned gaps: membership and review permission checks, `/forge` misses, and the Worker's never-free runs and queue reads (rejected: the outage fix alone; waiting for the 2026-12-02 measurements before planning; dropping it).

The outage: from 2026-11-30 23:53Z to 23:59Z the kixel-ai installation (184876198) had used 5,000 of 5,000 (`webhook` 1,788, `reconcile` 1,736, `runs` 793, `forge` 267, `queue` 190, `members` 75 in `github_spend`). The gate then refused the Worker's membership reads (`GET /orgs/kixel-ai/memberships/<login>: 403 … by Kixel Quest's count`), and every `POST /reviews` answered 503 from `Unknown` in `packages/web/src/auth.ts`. kixel-ai reached 5,000 in six of the 24 hours before that. [#1106](https://github.com/kixel-ai/quest/pull/1106) keeps a slice of each limit for membership reads as a stopgap; [#1076](https://github.com/kixel-ai/quest/pull/1076) and [#1087](https://github.com/kixel-ai/quest/pull/1087) (serving since 2026-12-01 00:07:47Z) brought kixel-ai's windows to 1,800–2,700 in the quiet hours after.

Rejected ways to raise the limit, recorded so they are not re-proposed without new facts:

- A second GitHub App for the same organizations would get its own installation budget, but GitHub's Terms of Service say "You may not share API tokens to exceed GitHub's rate limitations", and a second App made only for quota sits next to that line.
- GitHub Enterprise Cloud gives each installation 15,000 an hour (others scale past 20 repositories or users, to at most 12,500; kixel-ai has 13 repositories). Revisit only if a busy day still nears 5,000 after these quests and the measurement quests land.

Measure each child's effect on production D1's `github_routes` and `github_spend` (an agent runs it with the admin token from `bws` through D1's HTTP API) over a day of completed windows beginning an hour after its deploy, as the measurement quests above do.

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - the reconcile's share of the same budget
- [Measure webhook GitHub spend after rollout](/quest/m0/webhook-spend-after-deploy.md) - the webhook index's share
- [Back off failed membership reads per account](/quest/m0/members-retry-per-account.md) - per-account backoff for the membership reads this epic moves
