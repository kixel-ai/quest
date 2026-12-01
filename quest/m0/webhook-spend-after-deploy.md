# [XS] Measure webhook GitHub spend after rollout

## Goal

Confirm that a busy Kixel Quest installation keeps REST quota available for `/forge` and membership checks. Record the before and after numbers in the [webhook reads PR](https://github.com/kixel-ai/quest/pull/1076).

## Plan

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this follow-up (rejected: dropping it in favor of the existing factory spend charts).

Use completed resets in the UTC day ending 2026-11-30 18:00 UTC for the baseline. In that day the kixel-ai installation spent 32,856 REST requests under `webhook`, including 3,856 for check runs, 3,312 for combined statuses, 3,810 for paginated comparisons, 2,309 for nonrecursive trees, and 1,864 for blobs. It reached 5,000 in six hours. Its busiest single reset was 2026-11-30 06:59:03 UTC, with 2,799 webhook requests and 5,000 total. The moq-dev installation spent 23,807 under `webhook`, with 2,225 in its busiest reset and 4,618 as its largest total.

In that same day, `reconcile` spent 31,140 on kixel-ai, including 5,607 for check runs and 5,557 for combined statuses, and 25,023 on moq-dev. Keep those comparisons with the after measurement, since D1 retains the raw route counts for seven days.

Run the following queries on production D1 with the admin token from `bws`. The two bounds are epoch seconds. For the after period, use a day of completed resets beginning at least one hour after the cut has deployed, so the measured quota windows all began under the new Worker. Compare requests for both `webhook` and `reconcile`, plus total quota used, to catch spending that moved between callers.

```sql
SELECT i.account, r.caller, r.route, SUM(r.requests) AS paid, SUM(r.free) AS free
FROM github_routes r JOIN installations i ON i.id = r.installation_id
WHERE r.caller IN ('webhook', 'reconcile') AND r.reset > ?1 AND r.reset <= ?2
GROUP BY i.account, r.caller, r.route ORDER BY i.account, r.caller, paid DESC;

SELECT i.account, datetime(w.reset, 'unixepoch') AS ends_at, w.used, w.quota,
       COALESCE(s.requests, 0) AS webhook_paid
FROM github_windows w JOIN installations i ON i.id = w.installation_id
LEFT JOIN github_spend s ON s.installation_id = w.installation_id AND s.reset = w.reset AND s.caller = 'webhook'
WHERE w.reset > ?1 AND w.reset <= ?2
ORDER BY i.account, w.used DESC, webhook_paid DESC;
```

Historical `github_routes` rows only identify the installation and route. For the after period, read the repository IDs from D1 (`SELECT id FROM repositories WHERE id > 0`). For each ID, call `GET /repos/<id>/webhook-spend?from=<epoch>&to=<epoch>` on production with the bearer token of an admin from `quest login`. Collect the JSON results for the same completed resets as the D1 queries, then sort by paid calls. A repository removed and indexed anew starts with empty local counters.

`check_run_or_status` covers check and status deliveries that refresh the same PR facts. `pull_request_activity` covers PR deliveries and direct review uploads that carry no origin. Once [quest/m0/mark-origin.md](/quest/m0/mark-origin.md) ships, review uploads mark their numbers as `review_post`, and a read that also covers a PR delivery counts as `mixed`. `mixed` identifies a read coalesced across several kinds of pending work, `index` an index pass without a recorded trigger, and `runs` work after a batch of run reads. Actual run reads are attributed separately to `runs` in `github_spend`.

The index's direct Git object cache starts cold at rollout. Record the first window separately if it spikes, and use later windows for the comparison.

Decided 2026-12-01 (maintainer, /quest-run): ✅ the cut is serving. The [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985`, which has [#1076](https://github.com/kixel-ai/quest/pull/1076)'s merge commit `93a794d1` as an ancestor, made Worker version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z (`1796083667`). An hourly window that began at least an hour after it resets after 2026-12-01 02:07:47Z, so the after period's bounds are `?1 = 1796090867` and `?2 = 1796177267` (2026-12-02 02:07:47Z UTC); check that `?2` has passed before running the queries.

## Scheduled

- 2026-12-02 - the after period's day of completed resets ends 2026-12-02 02:07:47Z UTC

## Related

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - the other large spender
