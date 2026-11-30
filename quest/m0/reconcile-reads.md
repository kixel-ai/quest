# [S] Cut the reconcile's idle GitHub reads

## Goal

Each reconcile sweep reads from GitHub only what a 304 does not answer, so the largest and steadiest spender of an installation's hourly REST limit leaves a busy hour's room to the Worker's other callers and people's `/forge` reads.

## Plan

Measured 2026-11-28 from production D1 (`github_windows`, `github_spend`) for kixel-ai's 20 complete windows from 2026-11-27 14:53Z to 2026-11-28 09:57Z, after the earlier change: hours used a median 3,134 of 5,000, 3,571 at the 90th percentile, and 3,727 at most, never the 3,750 where the reserve starts refusing people's reads. `reconcile` is the largest caller at a mean of 1,123 an hour, and the one that does not follow work: its mean rose from 778 (2026-11-27 before noon) to 1,022 (afternoon) to 1,280 (2026-11-28 morning) while `webhook` fell from 832 to 617, and it still spent 1,300 to 1,400 in the small hours. The cron runs every 15 minutes over 14 repositories, so it is about 21 requests a repository a sweep.

Production now attributes each request to its route: the `github_routes` table (migration 0037) holds, per installation, window, caller, and route (GitHub's path template with the method and the query's parameter names, `route` in `src/spend.ts`), the requests that cost a unit and the responses that cost nothing. Its `requests` sum to `github_spend`'s for the same caller and window. It is pruned with the rest of the spend after `RETENTION`.

Once it holds a day of `reconcile` from completed windows begun after the deploy, list what each sweep reads by route (an agent runs it with the admin token from `bws`, `bun wrangler d1 execute kixel-quest --remote`, replacing `DEPLOYED` with the deploy's time in epoch seconds; the window running at the deploy lacks the earlier Worker's requests, so only a `reset` more than an hour after it counts):

```sql
SELECT i.account, r.route, SUM(r.requests) * 1.0 / w.n AS paid_per_window, SUM(r.free) * 1.0 / w.n AS free_per_window
FROM github_routes r
JOIN installations i ON i.id = r.installation_id
JOIN (SELECT installation_id, COUNT(DISTINCT reset) AS n FROM github_routes
      WHERE caller = 'reconcile' AND reset > DEPLOYED + 3600 AND reset < strftime('%s','now') GROUP BY 1) w
  ON w.installation_id = r.installation_id
WHERE r.caller = 'reconcile' AND r.reset > DEPLOYED + 3600 AND r.reset < strftime('%s','now')
GROUP BY 1, 2 ORDER BY paid_per_window DESC;
```

Then cut what a 304 does not answer, such as a read whose answer the sweep already holds, and measure the same query a day after the cut, with `DEPLOYED` the cut's deploy time; it averages per completed window, so the two days compare though the cut day holds a window fewer. For reference, `reconcile` spent 31,761 requests over 27 windows on kixel-ai (a mean of 1,176 a window) and 20,251 over 26 on moq-dev (779) in the day to 2026-11-29 08:37Z. Keep the periodic conditional reads that recover a webhook GitHub never delivered, and `BUDGET` and `RESERVE`.

## Waiting

- Worker rollout: the route attribution has deployed and `github_routes` holds a full day of completed windows for each installation, all begun after the deploy; check with `SELECT installation_id, MIN(reset), MAX(reset) FROM github_routes WHERE caller = 'reconcile' AND reset > DEPLOYED + 3600 AND reset < strftime('%s','now') GROUP BY installation_id` that each span is at least 86,400 seconds (`DEPLOYED` is the deploy's time in epoch seconds)

## Related

- [GitHub quota](/quest/m0/github-quota.md) - records the limit's use over time, which shows this cut
