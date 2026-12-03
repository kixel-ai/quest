-- Keep hardware samples separate from events: a run can finish hours after its start bucket was sent.
ALTER TABLE host_metrics
	ADD COLUMN IF NOT EXISTS person LowCardinality(String),
	ADD COLUMN IF NOT EXISTS os LowCardinality(String),
	ADD COLUMN IF NOT EXISTS arch LowCardinality(String),
	ADD COLUMN IF NOT EXISTS reported_at Nullable(DateTime64(3, 'UTC')),
	ADD COLUMN IF NOT EXISTS physical_cores Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS cpu_model Nullable(String),
	ADD COLUMN IF NOT EXISTS battery Nullable(Bool),
	ADD COLUMN IF NOT EXISTS samples Nullable(UInt16),
	MODIFY COLUMN cpu_ms Float64,
	MODIFY COLUMN memory_avg_bytes Float64,
	ADD COLUMN IF NOT EXISTS cpu_capacity_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS load_max Nullable(Float64),
	ADD COLUMN IF NOT EXISTS memory_available_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS swap_peak_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS oom_kills Nullable(UInt64),
	MODIFY COLUMN psi_cpu_ms Nullable(Float64),
	MODIFY COLUMN psi_memory_ms Nullable(Float64),
	MODIFY COLUMN psi_io_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS psi_cpu_full_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS psi_memory_full_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS psi_io_full_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS disk_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS disk_free_bytes Nullable(UInt64),
	MODIFY COLUMN disk_read_bytes Nullable(UInt64),
	MODIFY COLUMN disk_write_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS quest_tasks_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS nix_store_bytes Nullable(UInt64),
	MODIFY COLUMN net_rx_bytes Nullable(UInt64),
	MODIFY COLUMN net_tx_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS overlay_rx_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS overlay_tx_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS physical_rx_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS physical_tx_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS active_agents Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS active_gates Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS queued_gates Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS groups Array(Tuple(name String, cpu_ms Float64,
		memory_avg_bytes Nullable(Float64), memory_peak_bytes Nullable(Float64), io_read_bytes Nullable(Float64),
		io_write_bytes Nullable(Float64), psi_cpu_ms Nullable(Float64), psi_cpu_full_ms Nullable(Float64),
		psi_memory_ms Nullable(Float64), psi_memory_full_ms Nullable(Float64), psi_io_ms Nullable(Float64),
		psi_io_full_ms Nullable(Float64))),
	MODIFY ORDER BY (host, hour, person);

CREATE TABLE IF NOT EXISTS host_gate_runs (
	person LowCardinality(String),
	host LowCardinality(String),
	event_id String,
	start DateTime64(3, 'UTC'),
	end DateTime64(3, 'UTC'),
	admitted Nullable(DateTime64(3, 'UTC')),
	context LowCardinality(String),
	harness LowCardinality(Nullable(String)),
	session Nullable(String),
	repository LowCardinality(Nullable(String)),
	command LowCardinality(String),
	recipe LowCardinality(Nullable(String)),
	task LowCardinality(Nullable(String)),
	crate LowCardinality(Nullable(String)),
	exit Int64,
	cancelled Bool,
	wait_reason LowCardinality(Nullable(String)),
	cpu_ms Nullable(Float64),
	peak_memory_bytes Nullable(Float64),
	io_read_bytes Nullable(Float64),
	io_write_bytes Nullable(Float64),
	psi_cpu_ms Nullable(Float64),
	psi_memory_ms Nullable(Float64),
	psi_io_ms Nullable(Float64)
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(start)
ORDER BY (start, host, person, event_id);

CREATE TABLE IF NOT EXISTS host_admit_waits (
	person LowCardinality(String),
	host LowCardinality(String),
	event_id String,
	start DateTime64(3, 'UTC'),
	end DateTime64(3, 'UTC'),
	harness LowCardinality(Nullable(String)),
	session Nullable(String),
	wait_reason LowCardinality(String)
) ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(start)
ORDER BY (start, host, person, event_id);

ALTER TABLE cache_savings
	ADD COLUMN IF NOT EXISTS event_id String,
	ADD COLUMN IF NOT EXISTS run_id String,
	ADD COLUMN IF NOT EXISTS person LowCardinality(String),
	ADD COLUMN IF NOT EXISTS at Nullable(DateTime64(3, 'UTC')),
	ADD COLUMN IF NOT EXISTS repository LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS os LowCardinality(String),
	ADD COLUMN IF NOT EXISTS arch LowCardinality(String),
	ADD COLUMN IF NOT EXISTS tier LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS task LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS crate LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS outcome LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS provenance LowCardinality(Nullable(String)),
	ADD COLUMN IF NOT EXISTS cpu_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS elapsed_seconds Nullable(Float64),
	ADD COLUMN IF NOT EXISTS estimated_cpu_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS estimated_wall_seconds Nullable(Float64),
	ADD COLUMN IF NOT EXISTS detail LowCardinality(String),
	ADD COLUMN IF NOT EXISTS counter LowCardinality(String),
	ADD COLUMN IF NOT EXISTS counter_value Nullable(Float64),
	MODIFY ORDER BY (host, hour, cache, person, event_id);

-- Extract historical groups once. Subsequent ingest provides the typed data, including IDs and consented exits.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS shell_groups Array(Tuple(
	group_id Nullable(String), cpu_ms Nullable(Float64), shared Bool,
	calls Array(Tuple(command String, start DateTime64(3, 'UTC'), end DateTime64(3, 'UTC'), exit Nullable(Int64)))))
DEFAULT arrayMap(g -> (NULL, g.cpu, g.shared, arrayMap(c -> (c.command,
	parseDateTime64BestEffort(c.start, 3, 'UTC'), parseDateTime64BestEffort(c.end, 3, 'UTC'), NULL), g.calls)),
	JSONExtract(raw, 'shell', 'Array(Tuple(cpu Nullable(Float64), shared Bool, calls Array(Tuple(command String, start String, end String))))'));

ALTER TABLE sessions MATERIALIZE COLUMN shell_groups SETTINGS mutations_sync = 2;

CREATE OR REPLACE VIEW v_host_gate_runs AS
SELECT g.* EXCEPT (repository), ifNull(g.repository, nullIf(s.repository, '')) AS repository,
	if(g.repository IS NULL OR g.repository = s.repository, s.pulls, []) AS pulls
FROM host_gate_runs AS g FINAL
LEFT JOIN sessions AS s FINAL ON g.harness = s.harness AND g.session = s.session;

CREATE OR REPLACE VIEW v_host_waits AS
SELECT host, person, start, context, repository, harness, session, pulls, command, recipe, task, crate,
	'gate-queue' AS kind, wait_reason, dateDiff('millisecond', start, ifNull(admitted, end)) AS wait_ms
FROM v_host_gate_runs WHERE wait_reason IS NOT NULL OR ifNull(admitted, end) > start
UNION ALL
SELECT w.host, w.person, w.start, 'agent', nullIf(s.repository, ''), w.harness, w.session, s.pulls,
	NULL, NULL, NULL, NULL, 'agent-admit', w.wait_reason, dateDiff('millisecond', w.start, w.end)
FROM host_admit_waits AS w FINAL
LEFT JOIN sessions AS s FINAL ON w.harness = s.harness AND w.session = s.session;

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

CREATE OR REPLACE VIEW v_shell_groups AS
SELECT host, harness, session, parent, repository, s.pulls AS pulls,
	g.group_id AS group_id, g.cpu_ms AS cpu_ms, g.shared AS shared, g.calls AS calls,
	arrayMin(arrayMap(c -> c.start, g.calls)) AS first_start,
	arrayMax(arrayMap(c -> c.end, g.calls)) AS last_end
FROM sessions AS s FINAL ARRAY JOIN shell_groups AS g;

-- A historical copy names only its session's calls. Identical boundaries and CPU prove a common group only
-- within a common session tree. A missing ancestor is still a named parent; cycles cannot prove a common root.
CREATE OR REPLACE VIEW v_shell_cpu AS
WITH RECURSIVE
	ancestry AS (
		SELECT host, harness, session, first_start, last_end, assumeNotNull(cpu_ms) AS cpu_ms,
			parent AS next_parent, [session] AS lineage
		FROM v_shell_groups
		WHERE shared AND group_id IS NULL AND cpu_ms IS NOT NULL AND first_start >= now64(3) - INTERVAL 30 DAY
		UNION ALL
		SELECT a.host, a.harness, a.session, a.first_start, a.last_end, a.cpu_ms, s.parent,
			arrayPushBack(a.lineage, s.session)
		FROM ancestry AS a
		INNER JOIN sessions AS s FINAL ON s.host = a.host AND s.harness = a.harness AND s.session = a.next_parent
		WHERE NOT has(a.lineage, s.session)
	),
	roots AS (
		SELECT host, harness, session, first_start, last_end, cpu_ms,
			argMax(if(next_parent IS NULL, lineage[-1], assumeNotNull(next_parent)), length(lineage)) AS root_session,
			argMax(has(lineage, ifNull(next_parent, '')), length(lineage)) AS cycle
		FROM ancestry GROUP BY host, harness, session, first_start, last_end, cpu_ms
	),
	legacy AS (
		SELECT host, first_start, cpu_ms, count() AS copies,
			if(uniqExact(session) > 1 AND NOT cycle, 'deduplicated', 'historical shared (ambiguous)') AS attribution
		FROM roots GROUP BY host, harness, root_session, first_start, last_end, cpu_ms, cycle
	)
SELECT host, min(first_start) AS start, max(g.cpu_ms) AS cpu_ms, 'deduplicated' AS attribution, count() AS copies
FROM v_shell_groups AS g WHERE group_id IS NOT NULL AND g.cpu_ms IS NOT NULL AND first_start >= now64(3) - INTERVAL 30 DAY
GROUP BY host, group_id
UNION ALL
SELECT host, first_start, cpu_ms, 'deduplicated', 1
FROM v_shell_groups WHERE NOT shared AND group_id IS NULL AND cpu_ms IS NOT NULL AND first_start >= now64(3) - INTERVAL 30 DAY
UNION ALL
SELECT host, first_start, cpu_ms, attribution, copies FROM legacy;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_saturation
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host, hour)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, h.hour AS hour, host, person, os, arch, cpu_model, cores,
	round(100 * cpu_utilization, 2) AS cpu_pct, round(load_per_core, 2) AS peak_load_per_core,
	round(100 * memory_peak_utilization, 2) AS peak_ram_pct, memory_available_bytes, swap_peak_bytes, oom_kills,
	100 * psi_cpu AS cpu_stall_pct, 100 * psi_memory AS memory_stall_pct, 100 * psi_io AS io_stall_pct,
	100 * psi_cpu_full AS cpu_full_stall_pct, 100 * psi_memory_full AS memory_full_stall_pct, 100 * psi_io_full AS io_full_stall_pct,
	disk_free_bytes, 100 * disk_free_share AS disk_free_pct, quest_tasks_bytes, nix_store_bytes,
	overlay_rx_bytes, overlay_tx_bytes, physical_rx_bytes, physical_tx_bytes, active_agents, active_gates, queued_gates
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.cores IS NOT NULL AND h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3)
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_overview
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, hour)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, if(days = 30, toStartOfDay(h.hour), h.hour) AS hour, host,
	100 * sumOrNull(cpu_ms) / nullIf(sumOrNull(cpu_capacity_ms), 0) AS cpu_pct,
	100 * sumOrNull(memory_avg_bytes) / nullIf(sumOrNull(memory_bytes), 0) AS memory_pct,
	sum(gate_queue_ms) / nullIf(sum(gate_runs), 0) AS gate_queue_ms_per_run,
	sum(admit_wait_ms) / nullIf(sum(admit_waits), 0) AS admit_ms_per_wait
FROM v_host_health AS h ARRAY JOIN [1, 7, 30] AS days
WHERE h.hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND h.hour <= now64(3)
GROUP BY days, if(days = 30, toStartOfDay(h.hour), h.hour), host
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_workloads
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host, hour, workload)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, hour, host, g.name AS workload,
	100 * g.cpu_ms / nullIf(h.cpu_ms, 0) AS host_cpu_share_pct,
	g.cpu_ms / 3600000 AS cpu_hours,
	g.memory_peak_bytes AS peak_ram_bytes, g.io_read_bytes AS io_read_bytes, g.io_write_bytes AS io_write_bytes,
	g.psi_cpu_ms AS cpu_stall_ms, g.psi_memory_ms AS memory_stall_ms, g.psi_io_ms AS io_stall_ms
FROM (SELECT host, hour, cpu_ms, g FROM host_metrics FINAL ARRAY JOIN groups AS g) AS h
ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_commands
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, context, repository, pulls, command, recipe, task, crate, count() AS runs,
	sumOrNull(cpu_ms) / 3600000 AS cpu_hours,
	max(peak_memory_bytes) AS peak_ram_bytes, sumOrNull(io_read_bytes) AS io_read_bytes, sumOrNull(io_write_bytes) AS io_write_bytes,
	sumOrNull(psi_cpu_ms) / 1000 AS cpu_stall_seconds, sumOrNull(psi_memory_ms) / 1000 AS memory_stall_seconds,
	sumOrNull(psi_io_ms) / 1000 AS io_stall_seconds,
	countIf(exit != 0 AND NOT cancelled) AS failures, countIf(cancelled) AS cancellations,
	sumOrNullIf(cpu_ms, exit != 0 AND NOT cancelled) / 3600000 AS failed_cpu_hours
FROM v_host_gate_runs ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, command, recipe, task, crate
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_waits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, context, repository, pulls, kind, command, recipe, task, crate,
	ifNull(wait_reason, 'unknown') AS reason, count() AS waits, sum(wait_ms) / 1000 AS wait_seconds
FROM v_host_waits ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, context, repository, pulls, kind, command, recipe, task, crate, reason
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_shell_cpu
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, attribution, count() AS groups, sum(copies) AS recorded_copies,
	sum(cpu_ms) / 3600000 AS cpu_hours
FROM v_shell_cpu ARRAY JOIN [1, 7, 30] AS days
WHERE start >= now64(3) - toIntervalDay(days) AND start <= now64(3)
GROUP BY days, host, attribution
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_shell_exits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, repository, call.command AS command,
	count() AS calls, count(call.exit) AS measured_exits, countIf(call.exit != 0) AS nonzero_exits
FROM (SELECT host, repository, call FROM v_shell_groups ARRAY JOIN calls AS call)
ARRAY JOIN [1, 7, 30] AS days
WHERE call.start >= now64(3) - toIntervalDay(days) AND call.start <= now64(3)
GROUP BY days, host, repository, command
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

-- Scope a diff estimate to the matching repository, platform and unit. Use the previous 30 UTC days so a skipped
-- task cannot borrow a later run as its baseline. A whole Cargo task uses the sum of its measured crate work.
CREATE OR REPLACE VIEW v_host_cache_estimates AS
WITH
	skip_keys AS (
		SELECT DISTINCT repository, os, arch, task, crate, tier, toDate(hour) AS day
		FROM cache_savings FINAL
		WHERE outcome = 'skipped-diff' AND repository IS NOT NULL
			AND hour + INTERVAL 1 HOUR > now64(3) - INTERVAL 30 DAY AND hour <= now64(3)
	),
	measured AS (
		SELECT repository, os, arch, tier, task, match_crate, hour,
			sumOrNull(cpu_ms) AS cpu_ms, sumOrNull(elapsed_seconds) AS elapsed_seconds
		FROM cache_savings FINAL
		ARRAY JOIN if(crate IS NULL, [''], ['', assumeNotNull(crate)]) AS match_crate
		WHERE outcome = 'ran' AND hour >= now64(3) - INTERVAL 61 DAY
		GROUP BY host, person, repository, os, arch, tier, task, match_crate, hour, run_id
	),
	baseline AS (
		SELECT k.repository AS repository, k.os AS os, k.arch AS arch, k.task AS task, k.crate AS crate,
			k.tier AS tier, k.day AS day, quantileExactInclusiveOrNull(0.5)(r.cpu_ms) AS cpu_ms,
			quantileExactInclusiveOrNull(0.5)(r.elapsed_seconds) AS wall_seconds
		FROM skip_keys AS k
		INNER JOIN measured AS r ON k.repository = r.repository AND k.os = r.os AND k.arch = r.arch AND k.task = r.task
			AND ifNull(k.crate, '') = r.match_crate AND k.tier = r.tier
			AND toDate(r.hour) < k.day AND toDate(r.hour) >= k.day - 30
		GROUP BY k.repository, k.os, k.arch, k.task, k.crate, k.tier, k.day
	)
SELECT c.host AS host, c.hour AS hour, c.repository AS repository, c.os AS os, c.arch AS arch, c.task AS task,
	c.crate AS crate, c.tier AS tier, c.outcome AS outcome,
	if(c.outcome = 'skipped-diff', if(b.cpu_ms IS NULL AND b.wall_seconds IS NULL, NULL, 'historical median'), c.provenance) AS provenance,
	if(c.outcome = 'skipped-diff', b.cpu_ms, c.estimated_cpu_ms) AS estimated_cpu_ms,
	if(c.outcome = 'skipped-diff', b.wall_seconds, c.estimated_wall_seconds) AS estimated_wall_seconds
FROM cache_savings AS c FINAL
LEFT JOIN baseline AS b ON c.repository = b.repository AND c.os = b.os AND c.arch = b.arch AND c.task = b.task
	AND ifNull(c.crate, '') = ifNull(b.crate, '') AND c.tier = b.tier AND toDate(c.hour) = b.day
WHERE c.outcome IN ('hit-local', 'hit-remote', 'skipped-diff')
	AND c.hour + INTERVAL 1 HOUR > now64(3) - INTERVAL 30 DAY AND c.hour <= now64(3);

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_cache_estimates
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, repository, os, arch, task, crate, tier, outcome, provenance,
	count() AS hits_or_skips, count(e.estimated_cpu_ms) AS cpu_estimates, count(e.estimated_wall_seconds) AS wall_estimates,
	sumOrNull(e.estimated_cpu_ms) / 3600000 AS estimated_cpu_hours, sumOrNull(e.estimated_wall_seconds) AS estimated_wall_seconds
FROM v_host_cache_estimates AS e ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, repository, os, arch, task, crate, tier, outcome, provenance
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_host_cache_counts
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, host, cache, detail, counter,
	sumOrNull(counter_value) AS count, sumOrNullIf(bytes, cache = 'nix-substitute') AS downloaded_bytes
FROM cache_savings FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE counter != '' AND hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, cache, detail, counter
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;

-- Standard API list-price deltas in USD per million tokens (models.dev, 2026-12-03). Match exact model names.
-- Session totals lack the provider route, request size and billing tier needed to reproduce token-max pricing.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_prompt_cache
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, host)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp,
	map('gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
		'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5, 'claude-opus-4-6', 4.5,
		'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9) AS claude
SELECT 0::Int64 AS observed_ms, days, host, repository, harness, model, sum(read_tokens) AS cache_read_tokens,
	sumIf(read_tokens, rate = 0) AS unpriced_cache_read_tokens,
	sumOrNullIf(read_tokens * rate / 1000000, rate > 0) AS estimated_savings_usd,
	sumIf(read_tokens, rate = 0) = 0 AS estimated_savings_usd_complete
FROM (
	SELECT end, host, repository, harness, m.model AS model, m.cache_read AS read_tokens,
		multiIf(harness = 'codex', codex[ifNull(m.model, '')], harness = 'claude', claude[ifNull(m.model, '')], 0) AS rate
	FROM sessions FINAL ARRAY JOIN models AS m WHERE m.cache_read > 0 AND end >= now64(3) - INTERVAL 30 DAY AND end <= now64(3)
) ARRAY JOIN [1, 7, 30] AS days
WHERE end >= now64(3) - toIntervalDay(days)
GROUP BY days, host, repository, harness, model
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1;
