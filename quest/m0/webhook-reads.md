# [M] Cut the webhook's GitHub reads

## Goal

The webhook-driven index stays within a busy hour's share of an installation's REST limit, so a busy installation's hours stop ending at 5,000 of 5,000 and people's `/forge` reads and membership checks keep room.

## Plan

Measured 2026-11-30 from production D1 (`github_routes`) for the affected installation's window ending 05:58:59Z: `webhook` spent 2,658 of the 5,000, led by `git/trees/:x` (358 paid, 1,300 free), `compare/:x?per_page` (348 paid, 1,003 free), `commits/:x/check-runs` (346), `commits/:x/status` (270), `pulls/:x` (266), `compare/:x` (232), and `git/blobs/:x` (200). The three windows before it spent 4,441, 4,821, and 5,000 in all. [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) measured `webhook` at 617 to 832 an hour on 2026-11-27 and 28, so it has roughly tripled.

- Take a day of `github_routes` for `webhook` per repository and per route, and find which events drive the paid reads (queue merges, pushes to many branches, check suites).
- Answer from what the payload or the index already holds where it can (check and status reads after a `check_run` or `status` event that carries the result), and coalesce repeated reads of the same commit within a window.
- Measure the same query a day after the deploy and record both in the PR.

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - the other large spender
- [Read memberships even when an installation's limit is spent](/quest/m0/members-quota.md) - what a spent limit breaks today
