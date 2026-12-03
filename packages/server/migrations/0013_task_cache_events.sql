-- Collapse repeated lookups into hourly counters. No per-lookup identifiers or cache keys are stored.
CREATE TABLE IF NOT EXISTS task_cache_events (
	hour DateTime('UTC'),
	repository LowCardinality(String),
	task LowCardinality(String),
	authenticated Bool,
	requests UInt64,
	lookups UInt64,
	hits UInt64,
	saved_seconds Float64
) ENGINE = SummingMergeTree
PARTITION BY toYYYYMM(hour)
-- Index the authenticated repository-task pairs used to attribute anonymous lookups.
ORDER BY (authenticated, repository, task, hour)
TTL hour + INTERVAL 31 DAY;

-- Preserve UTC days inside the dashboard's hour-aligned reporting windows.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_task_cache
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, task, day, authenticated)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, toDate(hour, 'UTC') AS day, repository, task, authenticated,
	sum(requests) AS requests, sum(lookups) AS lookups, sum(hits) AS hits, sum(saved_seconds) AS saved_seconds
FROM task_cache_events ARRAY JOIN [1, 7, 30] AS days
WHERE hour BETWEEN toStartOfHour(now('UTC') - toIntervalDay(days)) AND now('UTC')
GROUP BY days, day, repository, task, authenticated
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Remote task cache lookup units, hits, and producer wall seconds per window, UTC day, repository, task, and authentication flag';
