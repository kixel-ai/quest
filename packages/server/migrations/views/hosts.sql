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

CREATE OR REPLACE VIEW ui_host_workloads AS
SELECT days, hour, host, g.name AS workload,
	100 * g.cpu_ms / nullIf(h.cpu_ms, 0) AS host_cpu_share_pct,
	g.cpu_ms / 3600000 AS cpu_hours,
	g.memory_peak_bytes AS peak_ram_bytes, g.io_read_bytes AS io_read_bytes, g.io_write_bytes AS io_write_bytes,
	g.psi_cpu_ms AS cpu_stall_ms, g.psi_memory_ms AS memory_stall_ms, g.psi_io_ms AS io_stall_ms
FROM (SELECT host, hour, cpu_ms, g FROM host_metrics FINAL ARRAY JOIN groups AS g) AS h
ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3);

CREATE OR REPLACE VIEW ui_quota AS
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, host, person, resource,
	min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, time bucket, host, person, and resource';

-- Select the whole winning snapshot. A source removed by a later publisher must disappear too.
CREATE OR REPLACE VIEW v_host_current AS
SELECT * FROM host_snapshots FINAL
WHERE (host, started_at, incarnation, sample) IN (
	SELECT host, untuple(max(tuple(started_at, incarnation, sample))) FROM host_snapshots GROUP BY host
)
COMMENT 'Newest producer state per host. Check status and observed_at before using retained values';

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
	),
	buckets AS (
		SELECT host, person, hour FROM host_metrics FINAL
		UNION DISTINCT
		SELECT host, person, hour FROM v_host_gate_hours
	)
SELECT
	b.host AS host, b.hour AS hour, b.person AS person,
	if(h.host = '', NULL, h.cores) AS cores, if(h.host = '', NULL, h.memory_bytes) AS memory_bytes,
	h.os AS os, h.arch AS arch, h.cpu_model AS cpu_model, h.physical_cores AS physical_cores,
	h.battery AS battery, h.samples AS samples,
	if(h.host = '', NULL, h.cpu_ms) AS cpu_ms,
	if(h.host = '', NULL, ifNull(h.cpu_capacity_ms, toFloat64(h.cores) * 3600000)) AS cpu_capacity_ms,
	if(h.host = '', NULL, h.memory_avg_bytes) AS memory_avg_bytes,
	h.cpu_ms / nullIf(ifNull(h.cpu_capacity_ms, toFloat64(h.cores) * 3600000), 0) AS cpu_utilization,
	h.memory_avg_bytes / nullIf(h.memory_bytes, 0) AS memory_utilization,
	h.memory_peak_bytes / nullIf(h.memory_bytes, 0) AS memory_peak_utilization,
	h.memory_available_bytes AS memory_available_bytes, h.swap_peak_bytes AS swap_peak_bytes,
	h.oom_kills AS oom_kills, h.load_max / nullIf(h.cores, 0) AS load_per_core,
	h.psi_cpu_ms / 3600000 AS psi_cpu, h.psi_memory_ms / 3600000 AS psi_memory, h.psi_io_ms / 3600000 AS psi_io,
	h.psi_cpu_full_ms / 3600000 AS psi_cpu_full, h.psi_memory_full_ms / 3600000 AS psi_memory_full, h.psi_io_full_ms / 3600000 AS psi_io_full,
	h.disk_free_bytes AS disk_free_bytes, h.disk_free_bytes / nullIf(h.disk_bytes, 0) AS disk_free_share,
	h.quest_tasks_bytes AS quest_tasks_bytes, h.nix_store_bytes AS nix_store_bytes,
	h.overlay_rx_bytes AS overlay_rx_bytes, h.overlay_tx_bytes AS overlay_tx_bytes,
	h.physical_rx_bytes AS physical_rx_bytes, h.physical_tx_bytes AS physical_tx_bytes,
	h.active_agents AS active_agents, h.active_gates AS active_gates, h.queued_gates AS queued_gates,
	h.gate_runs + g.gate_runs AS gate_runs, h.gate_queue_ms + g.gate_queue_ms AS gate_queue_ms, h.gate_run_ms + g.gate_run_ms AS gate_run_ms,
	(h.gate_queue_ms + g.gate_queue_ms) / nullIf(h.gate_runs + g.gate_runs, 0) AS gate_queue_ms_per_run,
	h.admit_waits + g.admit_waits AS admit_waits, h.admit_wait_ms + g.admit_wait_ms AS admit_wait_ms,
	c.cache_hits AS cache_hits, c.cache_misses AS cache_misses, c.cache_saved_ms AS cache_saved_ms,
	q.core_headroom AS core_headroom, q.graphql_headroom AS graphql_headroom, r.requests AS github_requests
FROM buckets AS b
LEFT JOIN host_metrics AS h FINAL ON h.host = b.host AND h.person = b.person AND h.hour = b.hour
LEFT JOIN quota AS q ON q.host = b.host AND q.hour = b.hour
LEFT JOIN requests AS r ON r.host = b.host AND r.hour = b.hour
LEFT JOIN caches AS c ON c.host = b.host AND c.person = b.person AND c.hour = b.hour
LEFT JOIN v_host_gate_hours AS g ON g.host = b.host AND g.person = b.person AND g.hour = b.hour;

-- Observation time can run backwards across restarts. Find the producer span
-- touching the request per host, keeping every intervening point and the last
-- earlier point per series. Only filter by observation time after computing lag.
CREATE OR REPLACE VIEW v_host_history AS
WITH bounds AS (
	SELECT host, min(tuple(started_at, incarnation, sample)) AS lo,
		max(tuple(started_at, incarnation, sample)) AS hi
	FROM v_host_observations
	WHERE observed_at >= {from_ms:Int64} AND observed_at < {until_ms:Int64}
	GROUP BY host
), points AS (
	SELECT host, kind, id, metric.name AS name, started_at, incarnation, sample, captured_at,
		received_at, cadence_ms, status, observed_at, epoch, state,
		metric.unit AS unit, metric.counter AS counter, metric.value AS value,
		tuple(started_at, incarnation, sample) AS position
	FROM v_host_observations ARRAY JOIN metrics AS metric
), bounded AS (
	SELECT * EXCEPT(position, lo, hi)
	FROM points INNER JOIN bounds USING (host)
	WHERE position BETWEEN lo AND hi
	UNION ALL
	SELECT host, kind, id, name, untuple(argMax(
		tuple(started_at, incarnation, sample, captured_at, received_at, cadence_ms, status, observed_at,
			epoch, state, unit, counter, value),
		position))
	FROM points INNER JOIN bounds USING (host)
	WHERE position < lo
	GROUP BY host, kind, id, name
), intervals AS (
	SELECT *,
		lagInFrame(toNullable(observed_at)) OVER series AS previous_at,
		lagInFrame(epoch) OVER series AS previous_epoch,
		lagInFrame(value) OVER series AS previous_value
	FROM bounded
	WINDOW series AS (PARTITION BY host, kind, id, name ORDER BY started_at, incarnation, sample
		ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
)
SELECT * EXCEPT(previous_epoch, previous_value),
	observed_at - previous_at AS elapsed_ms,
	toBool(ifNull(elapsed_ms > 3 * toInt64(cadence_ms), false)) AS gap,
	multiIf(previous_at IS NULL, 'first', epoch != previous_epoch, 'reset',
		elapsed_ms <= 0, 'nonpositive', counter AND value < previous_value, 'decrease', 'ok') AS boundary,
	if(counter AND boundary = 'ok', value - previous_value, NULL) AS delta,
	delta / (elapsed_ms / 1000) AS rate_per_second
FROM intervals WHERE observed_at >= {from_ms:Int64} AND observed_at < {until_ms:Int64}
COMMENT 'Observed gauges and cumulative counters in [from_ms, until_ms). Gap means over three recording ticks. Deltas cover the entire interval';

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
	100 * sumOrNull(cpu_ms) / nullIf(sumOrNull(cpu_capacity_ms), 0) AS cpu_pct,
	100 * sumOrNull(memory_avg_bytes) / nullIf(sumOrNull(memory_bytes), 0) AS memory_pct,
	sum(gate_queue_ms) / nullIf(sum(gate_runs), 0) AS gate_queue_ms_per_run,
	sum(admit_wait_ms) / nullIf(sum(admit_waits), 0) AS admit_ms_per_wait
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3)
GROUP BY days, if(days = 30, toStartOfDay(h.hour), h.hour), host;

CREATE OR REPLACE VIEW ui_host_saturation AS
SELECT days, h.hour AS hour, host, person, os, arch, cpu_model, cores,
	round(100 * cpu_utilization, 2) AS cpu_pct, round(load_per_core, 2) AS peak_load_per_core,
	round(100 * memory_peak_utilization, 2) AS peak_ram_pct, memory_available_bytes, swap_peak_bytes, oom_kills,
	100 * psi_cpu AS cpu_stall_pct, 100 * psi_memory AS memory_stall_pct, 100 * psi_io AS io_stall_pct,
	100 * psi_cpu_full AS cpu_full_stall_pct, 100 * psi_memory_full AS memory_full_stall_pct, 100 * psi_io_full AS io_full_stall_pct,
	disk_free_bytes, 100 * disk_free_share AS disk_free_pct, quest_tasks_bytes, nix_store_bytes,
	overlay_rx_bytes, overlay_tx_bytes, physical_rx_bytes, physical_tx_bytes, active_agents, active_gates, queued_gates
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.cores IS NOT NULL AND h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3);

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
