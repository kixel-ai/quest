# [S] Stop paying for repeat Actions run and queue rule reads

## Goal

The Worker's repeat reads of Actions runs and of a queued base's branch and rules cost no installation quota: each is answered from what Kixel Quest already holds, a webhook's payload, or a 304.

## Plan

In the three windows ending 2026-12-01 01:59Z to 03:59Z, kixel-ai paid (free in parentheses): `runs` `actions/runs/:x/attempts/:x` 242 (695), `attempts/:x/jobs` 231 (121), `actions/runs/:x/artifacts` 224 (0), `actions/runs?check_suite_id` 219 (0); `queue` `branches/*` 157 (0), `rules/branches/*` 157 (0). A route with no 304 at all is read unconditionally.

- `queue.ts` reads a base's branch and `rules/branches/*` on every pass: send them through the conditional client, or hold them and refresh on the `push`, `repository_ruleset`, and `branch_protection_rule` webhooks, whichever is simpler.
- `metrics.ts` lists a run attempt's artifacts: list each completed attempt's once and record that it did.
- `forge.ts` lists runs by `check_suite_id` (or `head_sha`): take the run from the `workflow_run` webhook payload, which carries its id and `check_suite_id`, and list only to recover a missed delivery.
- Read an attempt's jobs once it completes, not while it runs, unless something shown needs them live.

Measure each route's paid count before and after as the [epic](/quest/m0/github-spend/README.md) describes, and record it in the PR.

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - owns the reconcile's check-run, status, and compare reads
