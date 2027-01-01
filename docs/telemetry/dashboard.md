# Engineering dashboard

Set both `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` to serve the dashboard at `/`. Without them the
dashboard is disabled. Cloudflare Access protects the page, assets and named read-only reports.
The browser never needs a SQL token. Keep the Access policy separate from machine routes.

`GET /api/health` answers 503 while any alerting check degrades:

- **Alerting checks**: `clickhouse`, `heartbeats`, `treeSync`, `cacheHitRate`,
  plus:
  - `queue`: degrades while a land daemon's snapshot, a build, or a PR waiting
    with no live build is older than `stallMinutes`. PRs waiting behind a live
    build degrade it only once the queue has gone five times as long without
    landing or dropping a PR, or has posted no events since the oldest joined.
  - `treeSync` degrades when a pending push waits longer than `QUEST_TREE_SYNC_STALL_MINUTES`.
  - `sessionAttribution` degrades when the last match to PRs (`refreshedAt`) is
    at least `QUEST_ATTRIBUTION_STALE_MINUTES` old. An empty table never degrades.
    Both settings default to 60 minutes independently of `QUEST_QUEUE_STALL_MINUTES`.
  - `storedViews`: degrades while any scheduled ClickHouse view has gone an hour
    without a successful refresh, including a first refresh still pending an hour
    after startup or view creation. A failed first refresh degrades immediately.
  - `webhookRedelivery`: degrades while a GitHub delivery has failed with no
    successful retry (`unresolvedGuids`). One still failing after GitHub's
    three-day redelivery window is logged, moves to `expiredCount`, and no
    longer degrades.
  - `reviewSessions`: lists repositories whose review rounds of the last day
    name sessions the store lacks past the heartbeat staleness threshold, and
    degrades when more than half of a repository's are missing from more than
    one host.
- **Informational checks** (never degrade health): `spendAnomaly`, `escapeRate`,
  `streams`, plus:
  - `workflowRedStreaks`: `status` is `red` while any admitted, unarchived
    repository has a red streak on default-branch `push` or `schedule` runs
    (two consecutive failures, or one for release/deploy workflows; ignores
    cancelled/skipped runs and tolerated job failures; cleared by a green run or
    30 days of inactivity), listing each repository's open `red/` quests.
  - `runawaySessions`: up to 50 top-level sessions (`parent IS NULL`) in roles
    `coordinating`, `planning`, `implementing`, and `interactive` from the last
    hour costing at least both their role's 28-day p98 (`thresholds.roles`) and
    the 7-day cross-role p98 (`thresholds.costUsd`), using the higher as
    `thresholdUsd` (`coordinating` uses the shared p98 alone; baselines under 50
    sessions flag none).
  - `unpricedModels`: counts the last 24 hours' sessions whose model is absent
    from the price catalog ($0 cost).
  - `alertEscalations`: counts active escalated failures from the last 30 days
    not yet resolved and whose PR (if any) is still open, listing the latest 50.

Callers share one evaluation of the checks for up to a minute, and the server renews it in the background, so `checkedAt` can trail the request. All queries in an evaluation share a five-second deadline. Slower informational checks can appear unavailable on the dashboard without degrading health. `webhookRedelivery` is always current, and an evaluation that could not read an alerting check is not reused. A `?stale=` other than the configured threshold has its own evaluation.

`GET /api/runaways` takes the same token and answers only the runaway sessions, as `{ "count", "sessions" }`, or 503 when they could not be read. `quest pr status` and `quest records flush` read it directly.

Overview (`#attention`) surfaces active regressions and alerts (sharing `/api/health`'s spend spike, runaway session, escape-rate, cache hit, unpriced model, alert escalation, and red workflow detectors alongside CI failures, queue stalls/drops, expected host outages, and telemetry gaps), a 6-panel Grafana-style trend grid (7D / 14D / 28D), and an actionable backlog strip/table of untriaged issues and open PRs.
Backlog (`#projects`) lists repositories by actionable untriaged issue and PR counts (with `#projects/owner/repo` trend drill-downs and lagging upstream releases). Drafts count first; Merging includes GitHub auto-merge, GitHub's native queue, and candidates in a fresh Quest poll; Ready covers the remaining open PRs. After the initial GraphQL seed, signed enqueue and dequeue deliveries update native membership without API calls.

Spend & Quality (`#models/spend`, `#models/quality`, `#models/health`; `#models/experiments` redirects to `#models/health`) tracks consolidated spend trends, active runaway sessions, highest-spend open PRs, escape-rate trends, each model's session durations, and A/B experiment readouts, ended ones included. System (`#system/ci`, `#system/alerts`, `#system/caches`, `#system/fleet`, `#system/sources`) tracks CI/queue trends and backlogs, red workflows, alert remediation and escalations, cache hit rates, host health, and telemetry stream freshness.

Spend by day (`ui_spend`) is stored and refreshed every five minutes, and stream freshness (`ui_ingestion_health`) and red workflows every minute.

While visible, the page refreshes every minute and pauses in an open detail drawer.
