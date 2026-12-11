-- Ingestion freshness and host coverage, so a dead sender, a missing opt-in, or stalled webhook or CI ingestion shows
-- as such rather than as lower spend or zero bugs. Both read arrival (`ingested_at`, or `at` for heartbeats and App
-- repositories, which the server stamps on receipt), since a late upload of old events is still a live sender.

-- Each stream's latest live arrival ever and its arrivals in each window. App repositories report the repositories the
-- App admits now instead. A placeholder row per stream keeps one that never received anything as a zero-count row.
-- The R2 backfill stamps its rows before 2000 (IMPORTED in src/backfill.ts), so they never count as a live arrival.
CREATE OR REPLACE VIEW ui_ingestion_health AS
WITH (SELECT uniqExactIf(repository_id, admitted) FROM app_repositories FINAL) AS admitted
SELECT days, stream, maxIf(at, at >= toDateTime64('2000-01-01', 3, 'UTC')) AS latest_at,
	if(stream = 'app_repositories', admitted, countIf(at BETWEEN now64(3) - toIntervalDay(days) AND now64(3))) AS events
FROM (
	SELECT arrayJoin(['sessions', 'review_runs', 'decisions', 'host_metrics', 'pulls', 'quest_trees', 'ci_runs',
		'queue_events', 'breakage_reports', 'app_repositories']) AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at
	UNION ALL SELECT 'sessions', ingested_at FROM sessions FINAL
	UNION ALL SELECT 'review_runs', ingested_at FROM review_runs FINAL
	UNION ALL SELECT 'decisions', ingested_at FROM decisions FINAL
	UNION ALL SELECT 'host_metrics', ingested_at FROM host_metrics FINAL
	UNION ALL SELECT 'pulls', ingested_at FROM pulls FINAL
	UNION ALL SELECT 'quest_trees', ingested_at FROM quest_trees FINAL
	UNION ALL SELECT 'ci_runs', ingested_at FROM ci_runs FINAL
	UNION ALL SELECT 'queue_events', ingested_at FROM queue_events FINAL
	UNION ALL SELECT 'breakage_reports', ingested_at FROM breakage_reports FINAL
	UNION ALL SELECT 'app_repositories', at FROM app_repositories FINAL
) ARRAY JOIN [1, 7, 30] AS days
GROUP BY days, stream
COMMENT 'Dashboard: each ingestion stream''s latest arrival and arrivals per window (admitted repositories for app_repositories)';

-- Every host any host-sent stream named in the last 30 days, with its latest heartbeat and what it sent in each window,
-- so a host dead for days still shows on the 1-day view while a retired one drops off. Hosts post a heartbeat every 45
-- to 60 minutes, so one quiet for 2 hours is stale, as `/api/health` calls it by default (STALE_MINUTES in
-- src/health.ts). Decisions carry no host, so each is counted under its session's host; one whose session never
-- arrived counts under `(unknown)`, which no host name can be, so an opted-in host whose sessions are missing never
-- reads as zero. The R2 backfill's placeholder host (BACKFILL_HOST in src/backfill.ts) names no sender, so a row
-- naming it counts there too; imported rows themselves arrive stamped before 2000, outside every window, so they drop out.
-- Imported heartbeats keep the Worker's receipt time in `at`, so they are dropped by `ingested_at` instead.
CREATE OR REPLACE VIEW ui_host_coverage AS
SELECT days, host, maxIfOrNull(at, stream = 'heartbeats') AS last_heartbeat_at,
	multiIf(host = '(unknown)', 'unattributed', last_heartbeat_at IS NULL, 'no heartbeat',
		last_heartbeat_at < now64(3) - INTERVAL 2 HOUR, 'stale', 'active') AS host_status,
	countIf(stream = 'heartbeats' AND recent) AS heartbeats, countIf(stream = 'sessions' AND recent) AS sessions,
	countIf(stream = 'reviews' AND recent) AS reviews, countIf(stream = 'host_metrics' AND recent) AS host_metrics,
	countIf(stream = 'quota' AND recent) AS quota_samples, countIf(stream = 'decisions' AND recent) AS decisions
FROM (
	SELECT days, if(sender = 'r2-backfill', '(unknown)', sender) AS host, stream, at,
		at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent
	FROM (
		SELECT host AS sender, 'heartbeats' AS stream, at FROM heartbeats FINAL WHERE ingested_at >= toDateTime64('2000-01-01', 3, 'UTC')
		UNION ALL SELECT host, 'sessions', ingested_at FROM sessions FINAL
		UNION ALL SELECT host, 'reviews', ingested_at FROM review_runs FINAL
		UNION ALL SELECT host, 'host_metrics', ingested_at FROM host_metrics FINAL
		UNION ALL SELECT host, 'quota', ingested_at FROM quota_samples FINAL
		UNION ALL SELECT ifNull(nullIf(s.host, ''), '(unknown)'), 'decisions', d.ingested_at
		FROM decisions AS d FINAL
		LEFT JOIN (SELECT harness, session, host FROM sessions FINAL) AS s ON s.harness = d.harness AND s.session = d.session
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, host
HAVING max(at) >= now64(3) - INTERVAL 30 DAY
COMMENT 'Dashboard: each host''s latest heartbeat and status, and its sessions, reviews, host metrics, quota samples and decisions per window';
