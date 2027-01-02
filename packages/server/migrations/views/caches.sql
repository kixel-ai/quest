CREATE OR REPLACE VIEW ui_task_cache AS
SELECT days, toDate(hour, 'UTC') AS day, repository, task, authenticated,
	sum(requests) AS requests, sum(lookups) AS lookups, sum(hits) AS hits, sum(saved_seconds) AS saved_seconds
FROM task_cache_events ARRAY JOIN [1, 7, 30] AS days
WHERE hour BETWEEN toStartOfHour(now('UTC') - toIntervalDay(days)) AND now('UTC')
GROUP BY days, day, repository, task, authenticated
COMMENT 'Remote task cache lookup units, hits, and producer wall seconds per window, UTC day, repository, task, and authentication flag';
