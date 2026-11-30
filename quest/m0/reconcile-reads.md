# [S] Measure the reconcile once it keeps its token

## Goal

Each reconcile sweep reads from GitHub only what a 304 does not answer, confirmed in production, so the largest and steadiest spender of an installation's hourly REST limit leaves a busy hour's room to the Worker's other callers and people's `/forge` reads.

## Plan

The sweep used to mint a new installation token every 15 minutes, and GitHub's ETags differ per token, so nearly every conditional read it made was paid: over the 20 complete windows to 2026-11-30 18:56Z, `reconcile` paid for about 4,100 reads an hour across the three installations, and kixelated's `git/ref` paid 403 an hour with no 304 at all. It now keeps the cached token until it nears expiry, so only the first sweep on each new token should pay for reads whose answer is unchanged.

Once `github_routes` holds a day of `reconcile` from completed windows begun more than an hour after that deploy, list what each sweep reads by route (an agent runs it with the admin token from `bws`, through D1's HTTP API or `bun wrangler d1 execute kixel-quest --remote` with the database id from `wrangler d1 list`, replacing `DEPLOYED` with the deploy's time in epoch seconds). Since about 15:17Z on 2026-11-30 some requests are attributed to windows with nothing used whose `reset` moves with the clock (see `spend.ts`), so `COUNT(DISTINCT reset)` overcounts windows: divide by the span the range covers instead.

```sql
SELECT i.account, r.route, SUM(r.requests) * 3600.0 / w.span AS paid_per_hour, SUM(r.free) * 3600.0 / w.span AS free_per_hour
FROM github_routes r
JOIN installations i ON i.id = r.installation_id
JOIN (SELECT installation_id, MAX(reset) - MIN(reset) + 3600 AS span FROM github_routes
      WHERE caller = 'reconcile' AND reset > DEPLOYED + 3600 AND reset < strftime('%s','now') GROUP BY 1) w
  ON w.installation_id = r.installation_id
WHERE r.caller = 'reconcile' AND r.reset > DEPLOYED + 3600 AND r.reset < strftime('%s','now')
GROUP BY 1, 2 ORDER BY paid_per_hour DESC;
```

Before the fix (paid and free an hour): kixel-ai paid `commits/:x/check-runs` 273 (free 73), `commits/:x/status` 271 (76), `compare/:x?per_page` 194 (190), `pulls?head,per_page,state` 100 (6), `compare/:x` 92 (99); moq-dev paid `check-runs` 283 (84), `status` 282 (86), `compare/:x?per_page` 130 (148); kixelated paid `git/ref/heads/*` 403 (0), `pulls?per_page,state` 399 (399), `git/matching-refs/heads/*` 399 (0), `check-runs` and `status` 156 each (0). Expect each unchanged read to be paid about once an hour instead of four times. Then cut what a 304 still does not answer, such as a read whose answer the sweep already holds, and delete this quest. Keep the periodic conditional reads that recover a webhook GitHub never delivered, and `BUDGET` and `RESERVE`.

## Waiting

- Worker rollout: the change that keeps the sweep's token has deployed and `github_routes` holds a full day of completed `reconcile` windows begun more than an hour after it; check that `SELECT installation_id, MAX(reset) - MIN(reset) FROM github_routes WHERE caller = 'reconcile' AND reset > DEPLOYED + 3600 AND reset < strftime('%s','now') GROUP BY installation_id` is at least 86,400 for each installation
