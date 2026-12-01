# [S] Stop paying for repeat Actions run and queue rule reads

## Goal

The Worker's repeat reads of Actions runs and of a queued base's branch and rules cost no installation quota when GitHub's answer has not changed: each is answered from what Kixel Quest already holds, a webhook's payload, or a 304.

## Plan

In the three windows ending 2026-12-01 01:59Z to 03:59Z, kixel-ai paid (free in parentheses): `runs` `actions/runs/:x/attempts/:x` 242 (695), `attempts/:x/jobs` 231 (121), `actions/runs/:x/artifacts` 224 (0), `actions/runs?check_suite_id` 219 (0); `queue` `branches/*` 157 (0), `rules/branches/*` 157 (0). A route with no 304 at all is read unconditionally.

- `queue.ts` reads a base's branch and `rules/branches/*` on every pass: send both through the conditional client so an unchanged answer is a 304. Agent: no webhook-only cache, since the rules authorize landing and a late or lost `repository_ruleset` delivery must never let a candidate land without a newly required check.
- Attempt reads (`forge.ts` and `metrics.ts`) go through the conditional client, and an attempt that has ended by `ended` in `forge.ts` (completed, and not `action_required`, which resumes the same attempt once approved) is never read again once stored.
- `forge.ts` lists runs by `check_suite_id` (or `head_sha`): take the run from the `workflow_run` payload, which carries its id and `check_suite_id`, and list only to recover a missed delivery. `webhook.ts` today drops every `workflow_run` delivery but a scheduled completion, so widen that filter for this.
- Read an attempt's jobs once it completes, not while it runs, unless something shown needs them live.
- Artifacts: `judged_runs` already stops a second listing after a successful ingestion, so the paid count may be first listings only. Count repeats per attempt before changing anything there.

Measure each route's paid count before and after as the [epic](/quest/m0/github-spend/README.md) describes, and record it in the PR.

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - owns the reconcile's check-run, status, and compare reads
