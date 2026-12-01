# Keep the installations' GitHub budget off the review path and repeat reads

## Goal

No Kixel Quest installation reaches GitHub's hourly REST limit on a busy day, review uploads never wait on a per-person cap, and the Worker's repeat reads are free or skipped. Every read stays on the installation token, since agents already drain the hourly limit each person's GitHub tokens share.

Non-goals: the reconcile's and webhook index's check-run, status, and compare reads, which [reconcile-reads](/quest/m0/reconcile-reads.md) and [webhook-spend-after-deploy](/quest/m0/webhook-spend-after-deploy.md) measure and cut; the [GitHub API proxy](/quest/m0/github-proxy.md); a larger GitHub plan or a second App.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` after the review-upload outage): ✅ cover the unowned gaps: review permission checks, `/forge` misses, and the Worker's never-free runs and queue reads (rejected: the outage fix alone; waiting for the 2026-12-02 measurements before planning; dropping it).

Decided 2026-11-30 (maintainer, reopened after the plan's first review): ✅ keep `/forge` misses and review permission checks on the installation token (rejected: each person's own user token). GitHub counts every token a person holds (`gh`, personal access tokens, App user tokens) against one 5,000-an-hour limit, and 122 agent sessions on one maintainer host had hit `API rate limit exceeded for user ID`. Agents drain that limit, which is why `/forge` exists, so reads moved onto it would fail the same way, on the person's limit instead.

Two outages on 2026-11-30 and 2026-12-01:

- From 23:53Z to 23:59Z the kixel-ai installation (184876198) had used 5,000 of 5,000 (`webhook` 1,788, `reconcile` 1,736, `runs` 793, `forge` 267, `queue` 190, `members` 75 in `github_spend`). The gate refused the Worker's membership reads (`GET /orgs/kixel-ai/memberships/<login>: 403 … by Kixel Quest's count`), and `POST /reviews` answered 503 from `Unknown` in `packages/web/src/auth.ts`. [#1106](https://github.com/kixel-ai/quest/pull/1106) now keeps a slice of each limit for membership reads.
- At 04:29Z and 05:46Z, with kixel-ai at about 900 of 5,000, review uploads answered 503 with `Retry-After` up to the next clock hour: the sender's 50-point hourly review budget (`REVIEW_SENDER_SHARE` in `spend.ts`) was spent, since each governing upload re-read membership in every organization. [#1145](https://github.com/kixel-ai/quest/pull/1145) reuses a membership read from the last 15 minutes; [the review checks quest](/quest/m0/github-spend/review-checks.md) removes the cap.

Rejected ways to raise the limit, recorded so they are not re-proposed without new facts:

- A second GitHub App for the same organizations would get its own installation budget, but GitHub's Terms of Service say "You may not share API tokens to exceed GitHub's rate limitations", and a second App made only for quota sits next to that line.
- GitHub Enterprise Cloud gives each installation 15,000 an hour (others scale past 20 repositories or users, to at most 12,500; kixel-ai has 13 repositories). Revisit only if a busy day still nears 5,000 after these quests and the measurement quests land.

Measure each child's effect on production D1's `github_routes` and `github_spend` (an agent runs it with the admin token from `bws` through D1's HTTP API) over a day of completed windows beginning an hour after its deploy, as the measurement quests above do.

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - the reconcile's share of the same budget
- [Measure webhook GitHub spend after rollout](/quest/m0/webhook-spend-after-deploy.md) - the webhook index's share
- [Back off failed membership reads per account](/quest/m0/members-retry-per-account.md) - per-account backoff for the membership reads
- [Read GitHub on the caller's token while Kixel Quest's quota is spent](/quest/m0/forge-spent-reads.md) - the CLI's fallback once an installation is spent
