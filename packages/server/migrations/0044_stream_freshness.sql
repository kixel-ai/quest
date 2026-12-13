-- Per-stream freshness separates when a source observed its data from when the server received it, so a delayed or
-- replayed upload of old data never revives a stale stream. Host freshness moves from `host_metrics`, which senders no
-- longer post, to gate runs and cache savings.

-- Queue snapshots and gate runs had no arrival time. Existing rows take their observation time, written into every
-- part before the default changes (last, so a rerun after a failed view never stamps them now), since a part missing
-- the column would otherwise read the current default.
ALTER TABLE queue_snapshots ADD COLUMN IF NOT EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT at
	COMMENT 'When the server received the poll; `at` is when the land daemon took it.';
ALTER TABLE queue_snapshots MATERIALIZE COLUMN ingested_at SETTINGS mutations_sync = 2;
ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT end
	COMMENT 'When the server received the run; `end` is when it finished on the host.';
ALTER TABLE host_gate_runs MATERIALIZE COLUMN ingested_at SETTINGS mutations_sync = 2;

-- Each stream's latest live arrival and observation, its arrivals per window, and a status with its reason:
-- - `never-seen`: no live arrival ever.
-- - `stale`: a periodic source (queue snapshots, polled every few minutes) observed nothing within its window, which
--   matches QUEUE_STALL_MINUTES in src/health.ts.
-- - `quiet`: an event-driven source observed nothing in the reporting window, which an idle repository or host explains.
-- - `partial`: CI jobs whose results arrived without stage resources (`covered` of `expected` non-skipped jobs).
-- - `fresh (empty)`: every poll that arrived in the window found nothing queued.
-- App repositories report the repositories the App admits now instead. A placeholder row per stream keeps one that
-- never received anything as a zero-count row. The R2 backfill stamps its rows before 2000 (IMPORTED in
-- src/backfill.ts), so they never count as a live arrival or observation.
CREATE OR REPLACE VIEW ui_ingestion_health AS
WITH (SELECT uniqExactIf(repository_id, admitted) FROM app_repositories FINAL) AS admitted,
	toDateTime64('2000-01-01', 3, 'UTC') AS live
SELECT days, stream, if(stream = 'queue_snapshots', 'periodic', 'event') AS cadence,
	if(stream = 'queue_snapshots', 60, NULL) AS stale_minutes,
	maxIf(at, at >= live) AS latest_at, maxIf(observed, at >= live) AS observed_at,
	if(stream = 'app_repositories', admitted, countIf(recent)) AS events,
	if(stream = 'queue_snapshots', countIf(recent AND empty), NULL) AS empty_events,
	if(stream = 'ci_runs', countIf(recent AND staged), NULL) AS covered,
	if(stream = 'ci_runs', countIf(recent AND isNotNull(staged)), NULL) AS expected,
	multiIf(latest_at IS NULL, 'never-seen',
		observed_at < now64(3) - toIntervalMinute(ifNull(stale_minutes, 0)) AND stale_minutes IS NOT NULL, 'stale',
		stream != 'app_repositories' AND ifNull(observed_at < now64(3) - toIntervalDay(days), true), 'quiet',
		ifNull(covered < expected, false), 'partial',
		ifNull(empty_events > 0 AND empty_events = events, false), 'fresh (empty)',
		'fresh') AS status,
	multiIf(status = 'never-seen', 'Nothing has arrived since the stream began',
		status = 'stale', concat('No observation in the last ', toString(stale_minutes), ' minutes'),
		status = 'quiet', 'Nothing observed in the window, as when no work ran',
		status = 'partial', concat(toString(expected - covered), ' of ', toString(expected), ' CI jobs sent no stage resources'),
		status = 'fresh (empty)', 'Recent polls found nothing queued',
		'') AS reason
FROM (
	SELECT stream, at, observed, empty, staged, at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent, days
	FROM (
		SELECT arrayJoin(['sessions', 'review_runs', 'decisions', 'pulls', 'quest_trees', 'ci_runs', 'ci_stages',
			'queue_events', 'queue_snapshots', 'host_gate_runs', 'cache_savings', 'breakage_reports', 'app_repositories'])
			AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at, at AS observed,
			CAST(NULL, 'Nullable(Bool)') AS empty, empty AS staged
		UNION ALL SELECT 'sessions', ingested_at, ingested_at, NULL, NULL FROM sessions FINAL
		UNION ALL SELECT 'review_runs', ingested_at, ingested_at, NULL, NULL FROM review_runs FINAL
		UNION ALL SELECT 'decisions', ingested_at, ingested_at, NULL, NULL FROM decisions FINAL
		UNION ALL SELECT 'pulls', ingested_at, ingested_at, NULL, NULL FROM pulls FINAL
		UNION ALL SELECT 'quest_trees', ingested_at, ingested_at, NULL, NULL FROM quest_trees FINAL
		UNION ALL SELECT 'ci_runs', r.ingested_at, r.ended_at, NULL, if(r.status = 'skipped', NULL, s.staged)
		FROM ci_runs AS r FINAL
		LEFT JOIN (SELECT DISTINCT repository, run_id, attempt, job, true AS staged FROM ci_stages) AS s
			ON s.repository = r.repository AND s.run_id = r.run_id AND s.attempt = r.attempt AND s.job = r.job
		UNION ALL SELECT 'ci_stages', ingested_at, started_at, NULL, NULL FROM ci_stages FINAL
		UNION ALL SELECT 'queue_events', ingested_at, at, NULL, NULL FROM queue_events FINAL
		UNION ALL SELECT 'queue_snapshots', ingested_at, at, empty(entries), NULL FROM queue_snapshots FINAL
		UNION ALL SELECT 'host_gate_runs', ingested_at, end, NULL, NULL FROM host_gate_runs FINAL
		UNION ALL SELECT 'cache_savings', ingested_at, ifNull(at, toDateTime64(hour, 3, 'UTC')), NULL, NULL FROM cache_savings FINAL
		UNION ALL SELECT 'breakage_reports', ingested_at, ingested_at, NULL, NULL FROM breakage_reports FINAL
		UNION ALL SELECT 'app_repositories', at, at, NULL, NULL FROM app_repositories FINAL
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, stream
COMMENT 'Dashboard: each ingestion stream''s latest arrival and observation, arrivals per window, and status with its reason';

-- 0032's host coverage, counting gate runs and cache savings where it counted the retired hourly host metrics.
CREATE OR REPLACE VIEW ui_host_coverage AS
SELECT days, host, maxIfOrNull(at, stream = 'heartbeats') AS last_heartbeat_at,
	multiIf(host = '(unknown)', 'unattributed', last_heartbeat_at IS NULL, 'no heartbeat',
		last_heartbeat_at < now64(3) - INTERVAL 2 HOUR, 'stale', 'active') AS host_status,
	countIf(stream = 'heartbeats' AND recent) AS heartbeats, countIf(stream = 'sessions' AND recent) AS sessions,
	countIf(stream = 'reviews' AND recent) AS reviews, countIf(stream = 'gate_runs' AND recent) AS gate_runs,
	countIf(stream = 'cache_savings' AND recent) AS cache_savings,
	countIf(stream = 'quota' AND recent) AS quota_samples, countIf(stream = 'decisions' AND recent) AS decisions
FROM (
	SELECT days, if(sender = 'r2-backfill', '(unknown)', sender) AS host, stream, at,
		at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent
	FROM (
		SELECT host AS sender, 'heartbeats' AS stream, at FROM heartbeats FINAL WHERE ingested_at >= toDateTime64('2000-01-01', 3, 'UTC')
		UNION ALL SELECT host, 'sessions', ingested_at FROM sessions FINAL
		UNION ALL SELECT host, 'reviews', ingested_at FROM review_runs FINAL
		UNION ALL SELECT host, 'gate_runs', ingested_at FROM host_gate_runs FINAL
		UNION ALL SELECT host, 'cache_savings', ingested_at FROM cache_savings FINAL
		UNION ALL SELECT host, 'quota', ingested_at FROM quota_samples FINAL
		UNION ALL SELECT ifNull(nullIf(s.host, ''), '(unknown)'), 'decisions', d.ingested_at
		FROM decisions AS d FINAL
		LEFT JOIN (SELECT harness, session, host FROM sessions FINAL) AS s ON s.harness = d.harness AND s.session = d.session
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, host
HAVING max(at) >= now64(3) - INTERVAL 30 DAY
COMMENT 'Dashboard: each host''s latest heartbeat and status, and its sessions, reviews, gate runs, cache savings, quota samples and decisions per window';

-- New rows take their arrival time.
ALTER TABLE queue_snapshots MODIFY COLUMN IF EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
	COMMENT 'When the server received the poll; `at` is when the land daemon took it.';
ALTER TABLE host_gate_runs MODIFY COLUMN IF EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
	COMMENT 'When the server received the run; `end` is when it finished on the host.';
