# [S] Read memberships even when an installation's limit is spent

## Goal

Checking who belongs to an allowed account never fails because the Worker's other callers spent that account's installation limit, so a busy hour on one organization does not turn into 503s for its members' `quest` and review uploads.

## Plan

On 2026-11-30 one organization’s installation spent all 5,000 of its REST window ending 05:58:59Z (webhook 2,658, reconcile 836, runs 775, forge 329, queue 207, members 78), after 4,821 and 4,441 in the two windows before it. Its gate then refused the Worker's own `members` reads (`403 API rate limit exceeded ... by Kixel Quest's count`), and every person whose membership row had lapsed or never existed got 503 from `GET /forge`, `/records`, and review posts.

Open question, to settle in `/quest-plan` before starting:

- Keep the last slice of each installation's limit (say 2%) for `members`, refusing every other Worker caller before it, the way `RESERVE` keeps a share from people's reads in `packages/web/src/spend.ts`.
- Or read membership with the person's own user token (`GET /user/memberships/orgs/{org}`), which spends their limit rather than the installation's, keeping the installation read only for sign-in before a token exists.

Test in `packages/web/test/spend.test.ts` that a spent window still admits a `members` read, and in `packages/web/test/access.test.ts` that `GET /forge` answers 200 then.

## Related

- [Cut the webhook's GitHub reads](/quest/m0/webhook-reads.md) - frees the limit this protects a slice of
- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - same
