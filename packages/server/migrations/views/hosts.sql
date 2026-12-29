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
		UNION ALL SELECT host, 'sessions', ingested_at FROM v_sessions
		UNION ALL SELECT host, 'reviews', ingested_at FROM review_runs FINAL
		UNION ALL SELECT host, 'gate_runs', ingested_at FROM host_gate_runs FINAL
		UNION ALL SELECT host, 'cache_savings', ingested_at FROM cache_savings FINAL
		UNION ALL SELECT host, 'quota', ingested_at FROM quota_samples FINAL
		UNION ALL SELECT ifNull(nullIf(s.host, ''), '(unknown)'), 'decisions', d.ingested_at
		FROM decisions AS d FINAL
		LEFT JOIN (SELECT harness, arrayJoin(snapshots) AS session, host FROM v_sessions) AS s ON s.harness = d.harness AND s.session = d.session
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, host
HAVING max(at) >= now64(3) - INTERVAL 30 DAY
COMMENT 'Dashboard: each host''s latest heartbeat and status, and its sessions, reviews, gate runs, cache savings, quota samples and decisions per window';

CREATE OR REPLACE VIEW ui_quota AS
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, host, person, resource,
	min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, time bucket, host, person, and resource';

CREATE OR REPLACE VIEW v_host_gate_hours AS
SELECT host, person, hour, sum(gate_runs) AS gate_runs, sum(queue_ms) AS gate_queue_ms, sum(run_ms) AS gate_run_ms,
	sum(admit_waits) AS admit_waits, sum(admit_ms) AS admit_wait_ms
FROM (
	SELECT host, person, toStartOfHour(start) AS hour, count() AS gate_runs,
		sum(dateDiff('millisecond', start, ifNull(admitted, end))) AS queue_ms,
		sum(dateDiff('millisecond', ifNull(admitted, end), end)) AS run_ms, 0 AS admit_waits, 0 AS admit_ms
	FROM host_gate_runs FINAL GROUP BY host, person, hour
	UNION ALL
	SELECT host, person, toStartOfHour(start), 0, 0, 0, count(), sum(dateDiff('millisecond', start, end))
	FROM host_admit_waits FINAL GROUP BY host, person, toStartOfHour(start)
)
GROUP BY host, person, hour;

-- Preserve the columns exposed before host_gate_runs gained ingested_at.
CREATE OR REPLACE VIEW v_host_gate_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT g.* EXCEPT (repository, ingested_at), ifNull(g.repository, nullIf(s.repository, '')) AS repository,
	-- One a rename has since given another name still ran in the same repository.
	if(g.repository IS NULL OR g.repository = s.repository OR (s.repository_id != 0
		AND tupleElement(arrayLast(x -> tupleElement(x, 1) <= g.start, aliases[assumeNotNull(g.repository)]), 2) = s.repository_id),
		s.pulls, []) AS pulls
FROM host_gate_runs AS g FINAL
-- Each names the ID its session had then, which a resume may since have replaced.
LEFT JOIN (SELECT harness, arrayJoin(snapshots) AS session, repository, repository_id, pulls FROM v_sessions) AS s
	ON g.harness = s.harness AND g.session = s.session;

CREATE OR REPLACE VIEW v_host_observations AS
SELECT * EXCEPT(first_delivery) FROM host_observations FINAL
COMMENT 'One actual measurement per source and observation instant, including service and mount states';

CREATE OR REPLACE VIEW ui_host_commands AS
SELECT days, host, context, repository, pulls, command, recipe, task, crate, count() AS runs,
	sumOrNull(cpu_ms) / 3600000 AS cpu_hours,
	max(peak_memory_bytes) AS peak_ram_bytes, sumOrNull(io_read_bytes) AS io_read_bytes, sumOrNull(io_write_bytes) AS io_write_bytes,
	sumOrNull(psi_cpu_ms) / 1000 AS cpu_stall_seconds, sumOrNull(psi_memory_ms) / 1000 AS memory_stall_seconds,
	sumOrNull(psi_io_ms) / 1000 AS io_stall_seconds,
	countIf(exit != 0 AND NOT cancelled) AS failures, countIf(cancelled) AS cancellations,
	sumOrNullIf(cpu_ms, exit != 0 AND NOT cancelled) / 3600000 AS failed_cpu_hours
FROM v_host_gate_runs ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, command, recipe, task, crate;

CREATE OR REPLACE VIEW v_host_health AS
WITH
	quota AS (
		SELECT host, toStartOfHour(at) AS hour,
			minIfOrNull((limit - used) / limit, resource = 'core') AS core_headroom,
			minIfOrNull((limit - used) / limit, resource = 'graphql') AS graphql_headroom
		FROM quota_samples FINAL GROUP BY host, hour
	),
	requests AS (
		SELECT host, hour, sum(requests) AS requests FROM quota_requests FINAL GROUP BY host, hour
	),
	caches AS (
		SELECT host, person, hour, sum(hits) AS cache_hits, sum(misses) AS cache_misses, sum(saved_ms) AS cache_saved_ms
		FROM cache_savings FINAL GROUP BY host, person, hour
	)
SELECT
	g.host AS host, g.hour AS hour, g.person AS person,
	g.gate_runs AS gate_runs, g.gate_queue_ms AS gate_queue_ms, g.gate_run_ms AS gate_run_ms,
	g.gate_queue_ms / nullIf(g.gate_runs, 0) AS gate_queue_ms_per_run,
	g.admit_waits AS admit_waits, g.admit_wait_ms AS admit_wait_ms,
	c.cache_hits AS cache_hits, c.cache_misses AS cache_misses, c.cache_saved_ms AS cache_saved_ms,
	q.core_headroom AS core_headroom, q.graphql_headroom AS graphql_headroom, r.requests AS github_requests
FROM v_host_gate_hours AS g
LEFT JOIN quota AS q ON q.host = g.host AND q.hour = g.hour
LEFT JOIN requests AS r ON r.host = g.host AND r.hour = g.hour
LEFT JOIN caches AS c ON c.host = g.host AND c.person = g.person AND c.hour = g.hour;

-- 0015's v_host_waits with a gate queue wait's split; an agent admission's reads null.
CREATE OR REPLACE VIEW v_host_waits AS
SELECT host, person, start, context, repository, harness, session, pulls, command, recipe, task, crate,
	'gate-queue' AS kind, wait_reason, dateDiff('millisecond', start, ifNull(admitted, end)) AS wait_ms,
	waited_load_ms, waited_memory_ms, waited_queue_ms
FROM v_host_gate_runs WHERE wait_reason IS NOT NULL OR ifNull(admitted, end) > start
UNION ALL
SELECT w.host, w.person, w.start, 'agent', nullIf(s.repository, ''), w.harness, w.session, s.pulls,
	NULL, NULL, NULL, NULL, 'agent-admit', w.wait_reason, dateDiff('millisecond', w.start, w.end), NULL, NULL, NULL
FROM host_admit_waits AS w FINAL
-- Each names the ID its session had then, which a resume may since have replaced.
LEFT JOIN (SELECT harness, arrayJoin(snapshots) AS session, repository, pulls FROM v_sessions) AS s
	ON w.harness = s.harness AND w.session = s.session;

CREATE OR REPLACE VIEW ui_host_overview AS
SELECT days, if(days = 30, toStartOfDay(h.hour), h.hour) AS hour, host,
	sum(gate_queue_ms) / nullIf(sum(gate_runs), 0) AS gate_queue_ms_per_run,
	sum(admit_wait_ms) / nullIf(sum(admit_waits), 0) AS admit_ms_per_wait
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3)
GROUP BY days, if(days = 30, toStartOfDay(h.hour), h.hour), host;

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
