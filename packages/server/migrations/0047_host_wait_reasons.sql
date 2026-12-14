-- Setup alone can put a gate in v_host_waits. Count only reasons it actually waited on.
-- Older gates and agent admissions report just one reason and a wall-clock duration.
CREATE OR REPLACE VIEW ui_host_waits AS
SELECT days, host, context, repository, pulls, kind, command, recipe, task, crate,
	part.1 AS reason, count() AS waits, sum(part.2) / 1000 AS wait_seconds
FROM v_host_waits
ARRAY JOIN if(waited_load_ms IS NULL,
	[(ifNull(wait_reason, 'unknown'), wait_ms)],
	arrayFilter(x -> x.2 > 0, [
		('load', toInt64(ifNull(waited_load_ms, 0))),
		('memory', toInt64(ifNull(waited_memory_ms, 0))),
		('queue', toInt64(ifNull(waited_queue_ms, 0)))
	])) AS part
ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, kind, command, recipe, task, crate, reason;
