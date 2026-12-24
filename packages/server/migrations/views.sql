-- Consolidated plain views, refreshed on every startup.

-- Consolidated plain views, refreshed on every startup.

CREATE OR REPLACE VIEW ui_benchmarks AS
SELECT days, repository, branch, job, benchmark, measure, unit, at, run_id, attempt, value, minimum, maximum, change_pct
FROM (
	SELECT days, repository, branch, job, benchmark, measure, unit, at, run_id, attempt, value,
		value AS minimum, value AS maximum, 100 * (value - previous) / nullIf(abs(previous), 0) AS change_pct
	FROM (
		SELECT *, lagInFrame(toNullable(value)) OVER (PARTITION BY repository, branch, job, benchmark, measure, unit
			ORDER BY at, run_id, attempt ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous
		FROM benchmarks FINAL
	) ARRAY JOIN [1, 7] AS days
	WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	UNION ALL
	SELECT 30, repository, branch, job, benchmark, measure, unit, toStartOfDay(b.at, 'UTC'), 0, 0,
		quantileExactInclusive(0.5)(b.value), min(b.value), max(b.value), NULL
	FROM benchmarks AS b FINAL WHERE b.at BETWEEN now64(3) - INTERVAL 30 DAY AND now64(3)
	GROUP BY repository, branch, job, benchmark, measure, unit, toStartOfDay(b.at, 'UTC')
)
COMMENT 'Dashboard: per-run benchmark changes or daily medians and ranges over 30 days';

-- The first sample in the 30-day window still needs seven days of history. Compare before expanding
-- the windows, excluding the job itself and simultaneous starts from its baseline. Baselines and wall
-- times use successful attempts only, so early cancellations and fast failures cannot drag the median
-- down, while every attempt is compared because a timeout may end as cancelled. A metric flags only
-- after three prior successes report it.
CREATE OR REPLACE VIEW ui_ci_runs AS
WITH baselines AS (
	SELECT repository, workflow, job, status, started_at, duration_ms, cpu_ms, peak_memory_bytes,
		io_read_bytes, io_write_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms, nix_built_paths, nix_substituted_paths, nix_downloaded_bytes,
		countIf(status = 'success') OVER prior AS wall_samples,
		quantileExactInclusiveOrNullIf(0.5)(duration_ms, status = 'success') OVER prior AS wall_median,
		countIf(cpu_ms IS NOT NULL AND status = 'success') OVER prior AS cpu_samples,
		quantileExactInclusiveOrNullIf(0.5)(cpu_ms, status = 'success') OVER prior AS cpu_median,
		countIf(nix_built_paths IS NOT NULL AND status = 'success') OVER prior AS nix_samples,
		quantileExactInclusiveOrNullIf(0.5)(nix_built_paths, status = 'success') OVER prior AS nix_median
	FROM ci_runs FINAL
	WHERE started_at BETWEEN now64(3) - INTERVAL 37 DAY AND now64(3)
	WINDOW prior AS (PARTITION BY repository, workflow, job ORDER BY toUnixTimestamp64Milli(started_at)
		RANGE BETWEEN 604800000 PRECEDING AND 1 PRECEDING)
), jobs AS (
	SELECT *, (wall_samples >= 3 AND duration_ms > 2 * wall_median)
		OR (cpu_samples >= 3 AND cpu_ms > 2 * cpu_median)
		OR (nix_samples >= 3 AND nix_built_paths > 0 AND nix_median = 0) AS regression
	FROM baselines
)
SELECT days, repository, workflow, job, count() AS runs, countIf(status = 'failure') AS failures,
	avgOrNullIf(duration_ms, status = 'success') AS mean_wall_ms,
	quantileExactInclusiveOrNullIf(0.5)(duration_ms, status = 'success') AS p50_wall_ms,
	quantileExactInclusiveOrNullIf(0.95)(duration_ms, status = 'success') AS p95_wall_ms,
	maxOrNullIf(duration_ms, status = 'success') AS max_wall_ms,
	sumOrNull(cpu_ms) / 3600000 AS cpu_hours, maxOrNull(peak_memory_bytes) AS peak_memory_bytes,
	sumOrNull(io_read_bytes) AS io_read_bytes, sumOrNull(io_write_bytes) AS io_write_bytes,
	sumOrNull(psi_cpu_ms) AS psi_cpu_ms, sumOrNull(psi_memory_ms) AS psi_memory_ms, sumOrNull(psi_io_ms) AS psi_io_ms,
	sumOrNull(nix_built_paths) AS nix_built_paths, sumOrNull(nix_substituted_paths) AS nix_substituted_paths,
	sumOrNull(nix_downloaded_bytes) AS nix_downloaded_bytes, countIf(regression) AS regressions
FROM jobs ARRAY JOIN [1, 7, 30] AS days
WHERE started_at >= now64(3) - toIntervalDay(days)
GROUP BY days, repository, workflow, job
COMMENT 'Job counts and resources over all attempts, wall times over successes, and regressions against the preceding week';

CREATE OR REPLACE VIEW ui_ci_stages AS
WITH baselines AS (
	SELECT repository, workflow, job, stage, status, started_at, wall_ms, cpu_ms, peak_memory_bytes, nix_built_paths,
		countIf(status = 'success') OVER prior AS wall_samples,
		quantileExactInclusiveOrNullIf(0.5)(wall_ms, status = 'success') OVER prior AS wall_median,
		countIf(cpu_ms IS NOT NULL AND status = 'success') OVER prior AS cpu_samples,
		quantileExactInclusiveOrNullIf(0.5)(cpu_ms, status = 'success') OVER prior AS cpu_median,
		countIf(nix_built_paths IS NOT NULL AND status = 'success') OVER prior AS nix_samples,
		quantileExactInclusiveOrNullIf(0.5)(nix_built_paths, status = 'success') OVER prior AS nix_median
	FROM ci_stages FINAL
	WHERE started_at BETWEEN now64(3) - INTERVAL 37 DAY AND now64(3)
	WINDOW prior AS (PARTITION BY repository, workflow, job, stage ORDER BY toUnixTimestamp64Milli(started_at)
		RANGE BETWEEN 604800000 PRECEDING AND 1 PRECEDING)
), stages AS (
	SELECT *, (wall_samples >= 3 AND wall_ms > 2 * wall_median)
		OR (cpu_samples >= 3 AND cpu_ms > 2 * cpu_median)
		OR (nix_samples >= 3 AND nix_built_paths > 0 AND nix_median = 0) AS regression
	FROM baselines
)
SELECT days, repository, workflow, job, stage, count() AS runs, countIf(status = 'failure') AS failures,
	avgOrNullIf(wall_ms, status = 'success') AS mean_wall_ms,
	quantileExactInclusiveOrNullIf(0.5)(wall_ms, status = 'success') AS p50_wall_ms,
	quantileExactInclusiveOrNullIf(0.95)(wall_ms, status = 'success') AS p95_wall_ms,
	maxOrNullIf(wall_ms, status = 'success') AS max_wall_ms,
	sumOrNull(cpu_ms) / 3600000 AS cpu_hours, maxOrNull(peak_memory_bytes) AS peak_memory_bytes,
	sumOrNull(nix_built_paths) AS nix_built_paths, countIf(regression) AS regressions
FROM stages ARRAY JOIN [1, 7, 30] AS days
WHERE started_at >= now64(3) - toIntervalDay(days)
GROUP BY days, repository, workflow, job, stage
COMMENT 'Stage counts and resources over all attempts, wall times over successes, and regressions against the same stage in the preceding week';

-- Bucket the raw jobs independently so neither the chart nor the whole-window table averages percentiles.
CREATE OR REPLACE VIEW ui_ci_trend AS
SELECT days, if(days = 30, toStartOfDay(started_at), toStartOfHour(started_at)) AS hour, repository, workflow, job,
	quantileExactInclusiveOrNullIf(0.5)(duration_ms, status = 'success') AS p50_wall_ms,
	quantileExactInclusiveOrNullIf(0.95)(duration_ms, status = 'success') AS p95_wall_ms,
	maxOrNullIf(duration_ms, status = 'success') AS max_wall_ms, sumOrNull(cpu_ms) / 3600000 AS cpu_hours,
	maxOrNull(peak_memory_bytes) AS peak_memory_bytes,
	sumOrNull(nix_built_paths) AS nix_built_paths, sumOrNull(nix_substituted_paths) AS nix_substituted_paths
FROM ci_runs FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE started_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, repository, workflow, job
COMMENT 'CI trend by job, hourly or daily over 30 days, with wall times over successes';

CREATE OR REPLACE VIEW ui_host_cache_counts AS
SELECT days, host, cache, detail, counter,
	sumOrNull(counter_value) AS count, sumOrNullIf(bytes, cache = 'nix-substitute') AS downloaded_bytes
FROM cache_savings FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE counter != '' AND hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, cache, detail, counter;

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

CREATE OR REPLACE VIEW ui_host_workloads AS
SELECT days, hour, host, g.name AS workload,
	100 * g.cpu_ms / nullIf(h.cpu_ms, 0) AS host_cpu_share_pct,
	g.cpu_ms / 3600000 AS cpu_hours,
	g.memory_peak_bytes AS peak_ram_bytes, g.io_read_bytes AS io_read_bytes, g.io_write_bytes AS io_write_bytes,
	g.psi_cpu_ms AS cpu_stall_ms, g.psi_memory_ms AS memory_stall_ms, g.psi_io_ms AS io_stall_ms
FROM (SELECT host, hour, cpu_ms, g FROM host_metrics FINAL ARRAY JOIN groups AS g) AS h
ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3);

CREATE OR REPLACE VIEW ui_ingestion_health AS
WITH (SELECT uniqExactIf(repository_id, admitted) FROM app_repositories FINAL) AS admitted,
	toDateTime64('2000-01-01', 3, 'UTC') AS live
SELECT days, stream,
	maxIf(at, at >= live) AS latest_at, maxIf(observed, at >= live) AS observed_at,
	if(stream = 'app_repositories', admitted, countIf(recent)) AS events,
	if(stream = 'queue_snapshots', countIf(recent AND empty), NULL) AS empty_events,
	if(stream = 'ci_runs', countIf(recent AND staged), NULL) AS covered,
	if(stream = 'ci_runs', countIf(recent AND isNotNull(staged)), NULL) AS expected,
	multiIf(latest_at IS NULL, 'never-seen',
		stream != 'app_repositories' AND coalesce(observed_at, latest_at) < now64(3) - toIntervalDay(days), 'quiet',
		ifNull(covered < expected, false), 'partial',
		ifNull(empty_events > 0 AND empty_events = events, false), 'fresh (empty)',
		'fresh') AS status,
	multiIf(status = 'never-seen', 'Nothing has arrived since the stream began',
		status = 'quiet', 'Nothing observed in the window, as when no work ran',
		status = 'partial', concat(toString(expected - covered), ' of ', toString(expected), ' CI jobs sent no stage resources'),
		status = 'fresh (empty)', 'Recent polls found nothing queued',
		'') AS reason
FROM (
	SELECT stream, at, observed, empty, staged, at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent, days
	FROM (
		SELECT arrayJoin(['alerts', 'sessions', 'review_runs', 'decisions', 'pulls', 'quest_trees', 'ci_runs', 'ci_stages',
			'queue_events', 'queue_snapshots', 'host_gate_runs', 'cache_savings', 'breakage_reports', 'app_repositories',
			'workflow_jobs', 'workflow_runs'])
			AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at, at AS observed,
			CAST(NULL, 'Nullable(Bool)') AS empty, empty AS staged
		UNION ALL SELECT 'alerts', ingested_at, at, NULL, NULL FROM alerts FINAL
		UNION ALL SELECT 'sessions', ingested_at, end, NULL, NULL FROM sessions FINAL
		UNION ALL SELECT 'review_runs', ingested_at, NULL, NULL, NULL FROM review_runs FINAL
		UNION ALL SELECT 'decisions', ingested_at, at, NULL, NULL FROM decisions FINAL
		UNION ALL SELECT 'workflow_jobs', ingested_at, coalesce(completed_at, started_at, created_at), NULL, NULL FROM workflow_jobs FINAL
		UNION ALL SELECT 'workflow_runs', ingested_at, coalesce(updated_at, created_at), NULL, NULL FROM workflow_runs FINAL
		UNION ALL SELECT 'pulls', ingested_at, updated_at, NULL, NULL FROM pulls FINAL
		UNION ALL SELECT 'quest_trees', ingested_at, pushed_at, NULL, NULL FROM quest_trees FINAL
		UNION ALL SELECT 'ci_runs', r.ingested_at, r.ended_at, NULL, if(r.status = 'skipped' OR NOT k.sends, NULL, s.staged)
		FROM ci_runs AS r FINAL
		LEFT JOIN (SELECT DISTINCT repository, run_id, attempt, job, true AS staged FROM ci_stages) AS s
			ON s.repository = r.repository AND s.run_id = r.run_id AND s.attempt = r.attempt AND s.job = r.job
		LEFT JOIN (SELECT DISTINCT repository, workflow, job, true AS sends FROM ci_stages) AS k
			ON k.repository = r.repository AND k.workflow = r.workflow AND k.job = r.job
		UNION ALL SELECT 'ci_stages', ingested_at, started_at, NULL, NULL FROM ci_stages FINAL
		UNION ALL SELECT 'queue_events', ingested_at, at, NULL, NULL FROM queue_events FINAL
		UNION ALL SELECT 'queue_snapshots', ingested_at, at, empty(entries), NULL FROM queue_snapshots FINAL
		UNION ALL SELECT 'host_gate_runs', ingested_at, end, NULL, NULL FROM host_gate_runs FINAL
		UNION ALL SELECT 'cache_savings', ingested_at, ifNull(at, toDateTime64(hour, 3, 'UTC')), NULL, NULL FROM cache_savings FINAL
		UNION ALL SELECT 'breakage_reports', ingested_at, at, NULL, NULL FROM breakage_reports FINAL
		UNION ALL SELECT 'app_repositories', at, at, NULL, NULL FROM app_repositories FINAL
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, stream
COMMENT 'Dashboard: each ingestion stream''s latest arrival and observation, arrivals per window, and status with its reason';

CREATE OR REPLACE VIEW ui_open_issues AS
WITH changes AS (
	SELECT u.repository_id AS repository_id, u.number AS number, u.title AS title,
		u.labels AS labels, u.open AS open
	FROM issue_updates AS u FINAL INNER JOIN issue_seeds AS s FINAL ON s.repository_id = u.repository_id
	WHERE u.updated_at >= toStartOfSecond(s.began)
)
SELECT repository_id, i.number AS number, i.title AS title, i.labels AS labels
	FROM issue_seeds FINAL ARRAY JOIN issues AS i
	WHERE (repository_id, i.number) NOT IN (SELECT repository_id, number FROM changes)
UNION ALL
SELECT repository_id, number, title, labels FROM changes WHERE open;

CREATE OR REPLACE VIEW ui_queue_backlog AS
SELECT repository_id, repository, base, at, entries, length(entries) AS depth,
	arrayCount(e -> isNull(e.testing_since), entries) AS queued, depth - queued AS testing,
	dateDiff('millisecond', arrayReduce('minOrNull', arrayMap(e -> if(isNull(e.testing_since), e.enqueued_at, NULL), entries)), now64(3)) AS oldest_wait_ms,
	dateDiff('millisecond', arrayReduce('minOrNull', entries.testing_since), now64(3)) AS longest_build_ms
FROM queue_snapshots FINAL
WHERE at >= now64(3) - INTERVAL 7 DAY
COMMENT 'Live queues including empty polls, expiring after one week without a refresh';

CREATE OR REPLACE VIEW ui_quota AS
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, host, person, resource,
	min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
FROM quota_samples FINAL ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, host, person, resource
COMMENT 'Dashboard: lowest remaining GitHub quota share per window, time bucket, host, person, and resource';

CREATE OR REPLACE VIEW ui_task_cache AS
SELECT days, toDate(hour, 'UTC') AS day, repository, task, authenticated,
	sum(requests) AS requests, sum(lookups) AS lookups, sum(hits) AS hits, sum(saved_seconds) AS saved_seconds
FROM task_cache_events ARRAY JOIN [1, 7, 30] AS days
WHERE hour BETWEEN toStartOfHour(now('UTC') - toIntervalDay(days)) AND now('UTC')
GROUP BY days, day, repository, task, authenticated
COMMENT 'Remote task cache lookup units, hits, and producer wall seconds per window, UTC day, repository, task, and authentication flag';

-- A pass is available from its finish for a passing run and from its lookup for a hit, which holds the pass it read.
-- The digest is compared only within one repository, so a row with no repository matches nothing.
CREATE OR REPLACE VIEW v_cache_repeats AS
WITH passes AS (
	SELECT host, repository, task, crate, digest, if(outcome = 'ran', finished_at, looked_up_at) AS available_at
	FROM cache_savings FINAL
	WHERE cache = 'tasks' AND repository IS NOT NULL AND digest IS NOT NULL
		AND ((outcome = 'ran' AND passed) OR outcome IN ('hit-local', 'hit-remote'))
		AND available_at IS NOT NULL
)
SELECT r.host AS host, r.person AS person, r.at AS at, r.repository AS repository, r.os AS os, r.arch AS arch,
	r.task AS task, r.crate AS crate, r.tier AS tier, r.digest AS digest, r.passed AS passed,
	r.elapsed_seconds AS elapsed_seconds, r.cpu_ms AS cpu_ms,
	tupleElement(min((p.available_at, p.host)), 2) AS first_host,
	tupleElement(min((p.available_at, p.host)), 1) AS first_available_at
FROM cache_savings AS r FINAL
INNER JOIN passes AS p ON r.repository = p.repository AND r.task = p.task
	AND ifNull(r.crate, '') = ifNull(p.crate, '') AND r.digest = p.digest
WHERE r.cache = 'tasks' AND r.outcome = 'ran' AND r.looked_up_at IS NOT NULL
	AND p.host != r.host AND p.available_at <= r.looked_up_at
GROUP BY r.host, r.hour, r.cache, r.person, r.event_id, r.at, r.repository, r.os, r.arch, r.task, r.crate, r.tier,
	r.digest, r.passed, r.elapsed_seconds, r.cpu_ms
COMMENT 'Task units that ran on a digest another host had already passed in the same repository, task, and crate, one row per repeat, with the earliest such pass (first_host, first_available_at); passed false is a failed or cancelled run of inputs that passed elsewhere. A pass counts from its finished_at, or a hit from its looked_up_at, no later than the repeat''s looked_up_at. Rows with a null repository or digest match nothing.';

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
	baseline AS (
		SELECT k.repository AS repository, k.os AS os, k.arch AS arch, k.task AS task, k.crate AS crate,
			k.tier AS tier, k.day AS day, quantileExactInclusiveOrNull(0.5)(r.cpu_ms) AS cpu_ms,
			quantileExactInclusiveOrNull(0.5)(r.elapsed_seconds) AS wall_seconds
		FROM skip_keys AS k
		INNER JOIN (
			SELECT * FROM cache_savings FINAL WHERE outcome = 'ran' AND hour >= now64(3) - INTERVAL 61 DAY
		) AS r ON k.repository = r.repository AND k.os = r.os AND k.arch = r.arch AND k.task = r.task
			AND ifNull(k.crate, '') = ifNull(r.crate, '') AND k.tier = r.tier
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
SELECT g.* EXCEPT (repository, ingested_at), ifNull(g.repository, nullIf(s.repository, '')) AS repository,
	if(g.repository IS NULL OR g.repository = s.repository, s.pulls, []) AS pulls
FROM host_gate_runs AS g FINAL
LEFT JOIN sessions AS s FINAL ON g.harness = s.harness AND g.session = s.session;

CREATE OR REPLACE VIEW v_host_observations AS
SELECT * EXCEPT(first_delivery) FROM host_observations FINAL
COMMENT 'One actual measurement per source and observation instant, including service and mount states';

-- Keep the first version of a retried request, then the latest distinct decision for each source.
CREATE OR REPLACE VIEW v_latest_breakage_overrides AS
SELECT *
FROM (SELECT * FROM breakage_overrides ORDER BY written_at, request LIMIT 1 BY request)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY source;

-- all other evidence stands, including what a rename the App never saw leaves behind.
CREATE OR REPLACE VIEW v_repository_aliases AS
SELECT name, o.repository_id AS repository_id,
	if(row_number() OVER w = 1 AND NOT o.acquired, ifNull(c.created, toDateTime64('1900-01-01', 3, 'UTC')), at) AS since,
	uniqExact(o.repository_id) OVER (PARTITION BY name) AS holders
FROM (
	SELECT name, repository_id, at, acquired,
		lagInFrame(toNullable(repository_id)) OVER (PARTITION BY name ORDER BY at, NOT acquired, repository_id
			ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS previous
	FROM (
		SELECT name, repository_id, at, source, source IN ('repository.renamed', 'repository.transferred') AS acquired,
			argMinIf(name, at, acquired) OVER (PARTITION BY repository_id ORDER BY at, NOT acquired
				ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS next_acquired
		FROM repository_names FINAL
	)
	WHERE NOT (source IN ('pull_request', 'pull_request_review') AND name = next_acquired)
) AS o
LEFT JOIN (
	SELECT repository_id, min(created_at) AS created FROM repository_names FINAL GROUP BY repository_id
) AS c ON c.repository_id = o.repository_id
WHERE previous IS NULL OR previous != o.repository_id
WINDOW w AS (PARTITION BY name ORDER BY at, NOT o.acquired, o.repository_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
COMMENT 'Which repository ID each name resolves to from `since`; holders > 1 marks a name more than one repository went by';

-- Consolidated plain views, refreshed on every startup.

-- Claude Code can resume a session by rewriting its whole transcript under a new ID, unmarked, and removing the old
-- file, so token-max prices the copied prefix again. Such top-level snapshots share a millisecond start and grow in end
-- and cost; only the last counts. token-max gives a marked fork its own requests and start, so forks never collapse.
-- Parallel agy advisors share whole-second starts without sharing requests.
CREATE OR REPLACE VIEW v_sessions AS
WITH source AS (
	SELECT *, duration_ms, harness = 'claude' AND parent IS NULL AS resumable
	FROM sessions FINAL
), kept AS (
	SELECT * FROM source WHERE resumable
	WINDOW snapshots AS (PARTITION BY host, role, repository_id, repository, start)
	QUALIFY row_number() OVER (snapshots ORDER BY end DESC, cost DESC, session DESC) = 1
		OR min(end) OVER snapshots = max(end) OVER snapshots
		OR min(cost) OVER snapshots = max(cost) OVER snapshots
		OR argMax(cost, end) OVER snapshots < max(cost) OVER snapshots
	UNION ALL SELECT * FROM source WHERE NOT resumable
)
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, empty_poll_turns, empty_poll_tokens, cost, complete, unpriced_codes, catalog_revision, start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host,
	if(notEmpty(experiments), experiments, if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS experiments
FROM kept
COMMENT 'One row per agent session, collapsing cumulative Claude resume snapshots';


-- Effective API-value-per-dollar multipliers on $200/mo subscriptions (Claude Ultra, ChatGPT Pro 20x, Google AI
-- Ultra 20x), from https://mypriors.com/subsidies (2026-12-12). Models not listed yield NULL in subscription-effective
-- views so unmapped historical or pay-as-you-go models never mix API dollars into subscription-dollar sums.
-- Refresh when a vendor changes $200 plan quotas or preliminary readings (GPT-6.3 Astra, Gemini 4 Neon) mature.
CREATE OR REPLACE VIEW v_subscription_multipliers AS
SELECT map(
	'claude-opus-5-6', 66.07,
	'claude-sonnet-5-6', 66.07,
	'claude-opus-5-5', 66.07,
	'claude-sonnet-5-5', 66.07,
	'claude-haiku-5-5', 47.19,
	'claude-fable-5-2', 27.23,
	'claude-opus-5', 60.15,
	'claude-sonnet-5', 60.15,
	'claude-opus-4-8', 60.15,
	'claude-fable-5', 17.75,
	'claude-fable-5-1', 12.83,
	'gpt-6.3-astra', 45.94,
	'gpt-6.2-sol', 19.42,
	'gpt-6.2-astra', 15.31,
	'gpt-6.1-sol', 29.87,
	'gpt-6.1-terra', 28.02,
	'gpt-6-astra', 28.02,
	'gpt-6-sol', 32.34,
	'gpt-6-luna', 13.53,
	'gemini-4-neon', 48.04,
	'gemini-4-carbon', 41.71,
	'gemini-4-hydrogen', 41.71,
	'gemini-4', 41.71,
	'gemini-3.8-flash', 41.71
) AS multipliers
COMMENT 'API-value-per-dollar multipliers on $200/mo subscriptions by model ID (mypriors.com/subsidies, 2026-12-12)';

-- Each seat window's readings in time order, one per instant whichever hosts sent it, and the burn since the previous
-- reading. Use rises against the highest earlier reading of the same period, so interleaved hosts' rounding never
-- counts twice. A period ends at a reset or a refund. A reset moves the reset time forward by over an hour, either
-- once the previous one passed or as use fell; jitter under an hour never resets. A refund is use falling with a grant
-- claimed since the previous reading. A reset's first reading burned its whole use, while a refund's burn is unknown
-- (NULL). Any other fall over a point is ambiguous: its burn is unknown, and later rises still count only past the
-- period's earlier high, so a glitch never invents burn. A gap over three five-minute ticks is flagged; its burn still
-- counts, since use is cumulative within a period, but it cannot be placed in time.
-- Every step windows over the table's own key order, which ClickHouse reads without sorting; a GROUP BY would lose it.
-- Copies of one instant (a retry, or hosts reading the seat together) sort next to each other and agree, so each
-- reading but the first at its instant is dropped.
CREATE OR REPLACE VIEW v_subscription_quota AS
WITH
	copies AS (
		SELECT provider, account, pool, window, at, used_percent, resets_at, monthly_usd, share_of_weekly, grant,
			grant_result, grant_at,
			ifNull(lagInFrame(toNullable(at)) OVER (PARTITION BY provider, account, pool, window ORDER BY at
				ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) = at, false) AS copy
		FROM subscription_quota_samples
	),
	readings AS (SELECT * EXCEPT (copy) FROM copies WHERE NOT copy),
	steps AS (
		SELECT *,
			lagInFrame(toNullable(at)) OVER previous AS prev_at,
			lagInFrame(toNullable(used_percent)) OVER previous AS prev_used,
			lagInFrame(resets_at) OVER previous AS prev_resets_at,
			used_percent < prev_used - 1 AS dropped,
			multiIf(
				prev_at IS NULL, 'first',
				ifNull(prev_resets_at <= at AND (resets_at > prev_resets_at + INTERVAL 1 HOUR
					OR (resets_at IS NULL AND (dropped OR used_percent = 0))), false), 'reset',
				ifNull(dropped AND grant_at > prev_at, false), 'refund',
				ifNull(dropped AND resets_at > prev_resets_at + INTERVAL 1 HOUR, false), 'reset',
				ifNull(dropped, false), 'ambiguous',
				'') AS boundary
		FROM readings
		WINDOW previous AS (PARTITION BY provider, account, pool, window ORDER BY at ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
	),
	periods AS (
		SELECT *, sum(boundary IN ('first', 'reset', 'refund')) OVER (PARTITION BY provider, account, pool, window ORDER BY at
			ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS period
		FROM steps
	)
SELECT provider, pool, account, window, at, used_percent, resets_at, monthly_usd, share_of_weekly, grant, grant_result,
	grant_at, period, boundary,
	dateDiff('second', prev_at, at) AS interval_seconds,
	toBool(ifNull(interval_seconds > 900, false)) AS gap,
	-- Periods only increase, so the greatest earlier (period, use) holds this period's highest use on any row that does
	-- not start one.
	multiIf(boundary = 'reset', used_percent, boundary = '', greatest(0, used_percent - tupleElement(
		max((period, used_percent)) OVER (PARTITION BY provider, account, pool, window ORDER BY at
			ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 2)), NULL) AS delta_percent,
	if(window = 'seven_day', delta_percent / 100 * monthly_usd / 4.33, NULL) AS capacity_usd
FROM periods
COMMENT 'Subscription quota readings per seat window with positive burn since the previous reading, period boundaries, gaps, and full-capacity weekly $';

CREATE OR REPLACE VIEW ui_host_cache_estimates AS
SELECT days, host, repository, os, arch, task, crate, tier, outcome, provenance,
	count() AS hits_or_skips, count(e.estimated_cpu_ms) AS cpu_estimates, count(e.estimated_wall_seconds) AS wall_estimates,
	sumOrNull(e.estimated_cpu_ms) / 3600000 AS estimated_cpu_hours, sumOrNull(e.estimated_wall_seconds) AS estimated_wall_seconds
FROM v_host_cache_estimates AS e ARRAY JOIN [1, 7, 30] AS days
WHERE hour + INTERVAL 1 HOUR > now64(3) - toIntervalDay(days) AND hour <= now64(3)
GROUP BY days, host, repository, os, arch, task, crate, tier, outcome, provenance;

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

-- Apart from v_repository_lookup, so only views resolving names written without their ID build it: `aliases[name]`
-- lists a name's runs by `since`, so the last run starting by an instant holds the name then.
CREATE OR REPLACE VIEW v_alias_lookup AS
SELECT mapFromArrays(groupArray(name), groupArray(runs)) AS aliases FROM (
	SELECT name, arraySort(groupArray((since, repository_id))) AS runs FROM v_repository_aliases GROUP BY name
)
COMMENT 'One row: each name''s runs as (since, repository_id) in order';

-- ClickHouse plans each reference to a view separately. Emit all effects of a decision in one pass,
-- keeping exact keys distinct from absorbed bare pairs and retaining the latest effect per key.
CREATE OR REPLACE VIEW v_breakage_override_effects AS
SELECT o.*, (effect.1, effect.2) AS key, effect.3 AS replacement
FROM v_latest_breakage_overrides AS o
ARRAY JOIN arrayFilter(e -> e.4, [
	(source, false, false, removed OR source != destination),
	(destination, false, true, NOT removed),
	(source_pair, true, false, source_pair.1 != 0),
	(destination_pair, true, false, destination_pair.1 != 0)
]) AS effect
ORDER BY written_at DESC, request DESC
LIMIT 1 BY key;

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
LEFT JOIN sessions AS s FINAL ON w.harness = s.harness AND w.session = s.session;

-- Which ID holds each name now: its last run, as v_alias_lookup orders them, and where GitHub redirects it.
CREATE OR REPLACE VIEW v_name_holders AS
SELECT name, argMax(repository_id, (since, repository_id)) AS repository_id FROM v_repository_aliases GROUP BY name
COMMENT 'Each name evidence covers and the repository ID that holds it now';

CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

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


-- one whose round no post holds takes its own post's ID, else the name's holder when it was read. A finding reposted
-- under the new name (`quest review --accept`) keeps its latest copy, whose path and starting line it carries.
CREATE OR REPLACE VIEW v_finding_outcomes AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	posted AS (
		SELECT repository, number, harness, session, round,
			if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
		FROM review_rounds FINAL
	),
	findings AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(f.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(f.ingested_at, 3155760000000), f.ingested_at), aliases[f.repository]), 2)) AS id,
			if(id = 0, f.repository, '') AS unresolved, f.repository AS repository, f.number AS number, f.harness AS harness,
			f.session AS session, f.round AS round, f.finding AS finding, f.severity AS severity, f.path AS path,
			f.line_start AS line_start
		FROM review_findings AS f FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (f.repository, f.number, f.harness, f.session, f.round)
		WHERE NOT f.note
		ORDER BY f.ingested_at DESC
		LIMIT 1 BY id, unresolved, number, harness, session, round, finding
	),
	verdicts AS (
		SELECT multiIf(p.id != 0, p.id, o.repository_id != 0, o.repository_id,
				tupleElement(arrayLast(x -> tupleElement(x, 1) <= o.named_at, aliases[o.repository]), 2)) AS id,
			if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
			o.round AS round, o.finding AS finding, argMax(o.outcome, o.ingested_at) AS outcome,
			argMax(o.reason, o.ingested_at) AS reason
		FROM finding_outcomes AS o FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (o.repository, o.number, o.harness, o.session, o.round)
		GROUP BY id, unresolved, number, harness, session, round, finding
	),
	supersessions AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(s.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(s.ingested_at, 3155760000000), s.ingested_at), aliases[s.repository]), 2)) AS id,
			if(id = 0, s.repository, '') AS unresolved, s.number AS number, s.harness AS harness, s.session AS session,
			s.round AS round, s.finding AS finding, argMax(s.reason, s.ingested_at) AS reason,
			argMax((s.carried_round, s.carried_finding), s.ingested_at) AS carried
		FROM finding_supersessions AS s FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (s.repository, s.number, s.harness, s.session, s.round)
		GROUP BY id, unresolved, number, harness, session, round, finding
	),
	-- One owner per round, the person who posted its first order, so a round replayed through the Worker and direct
	-- ingest reads as one finding; ties break by ID, never by when a copy was ingested.
	rounds AS (
		SELECT if(p.id != 0, p.id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= if(o.ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(o.ingested_at, 3155760000000), o.ingested_at), aliases[o.repository]), 2)) AS id,
			if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
			o.round AS round, argMin(o.github_id, (o.review_order, o.github_id)) AS github_id,
			argMin(o.seat, (o.review_order, o.github_id)) AS seat, min(o.review_order) AS first_order
		FROM review_round_orders AS o FINAL
		LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
			= (o.repository, o.number, o.harness, o.session, o.round)
		GROUP BY id, unresolved, number, harness, session, round
	),
	seats AS (
		SELECT id, unresolved, number, seat, github_id, groupArray((harness, session, first_order)) AS ordered
		FROM rounds
		GROUP BY id, unresolved, number, seat, github_id
	)
SELECT f.id AS id, f.unresolved AS unresolved, f.repository AS repository, f.number AS number, f.harness AS harness,
	f.session AS session, f.round AS round, f.finding AS finding, f.severity AS severity, f.path AS path,
	f.line_start AS line_start, tupleElement(p.carried, 1) AS carried_round, tupleElement(p.carried, 2) AS carried_finding,
	multiIf(
		o.outcome NOT IN ('', 'superseded'), o.outcome,
		p.reason != '' OR arrayExists(
			x -> x.3 > r.first_order AND (x.1 != f.harness OR x.2 != f.session), s.ordered
		), 'superseded',
		''
	) AS outcome,
	multiIf(o.outcome NOT IN ('', 'superseded'), o.reason, p.reason != '', p.reason, NULL) AS reason
FROM findings AS f
LEFT JOIN verdicts AS o ON (o.id, o.unresolved, o.number, o.harness, o.session, o.round, o.finding)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round, f.finding)
LEFT JOIN supersessions AS p ON (p.id, p.unresolved, p.number, p.harness, p.session, p.round, p.finding)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round, f.finding)
LEFT JOIN rounds AS r ON (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
	= (f.id, f.unresolved, f.number, f.harness, f.session, f.round)
LEFT JOIN seats AS s ON (s.id, s.unresolved, s.number, s.seat, s.github_id) = (r.id, r.unresolved, r.number, r.seat, r.github_id)
COMMENT 'Each posted finding (notes apart) by resolved repository ID (`id`, else its name as `unresolved`) with its effective outcome, '''' while open; `carried_round` and `carried_finding` name the later round''s finding that kept it open, null where none did; `repository` is the name its latest copy was posted under';

-- Apart from v_repositories, whose name resolution would otherwise be planned again by every view that filters on this.
CREATE OR REPLACE VIEW v_archived_repositories AS
SELECT repository_id FROM app_repositories FINAL GROUP BY repository_id HAVING argMax(archived, (admitted, at))
COMMENT 'Each repository ID GitHub had archived when last listed';

-- An ID whose latest name now resolves to another, as when it was deleted or renamed unseen and the other took the name
-- (and maybe renamed again, which leaves GitHub redirecting it there), shows marked with its ID, so neither's rows ever
-- appear as the other's. A marked name holds a space, which no GitHub name can, and views give it no link.
CREATE OR REPLACE VIEW v_repositories AS
WITH (SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
SELECT n.repository_id AS repository_id, n.name AS name,
	if(holders[n.name] IN (0, n.repository_id), n.name, concat(n.name, ' (id ', toString(n.repository_id), ')')) AS shown,
	n.repository_id IN (SELECT repository_id FROM app_repositories FINAL WHERE admitted) AS admitted,
	n.repository_id IN (SELECT repository_id FROM v_archived_repositories) AS archived
FROM (
	SELECT repository_id, argMax(name, at) AS name FROM repository_names FINAL GROUP BY repository_id
) AS n
COMMENT 'Each known repository ID, its latest name, how views show it (marked with its ID once that name resolves to another repository), whether the App holds it under an internal owner, and whether GitHub had it archived when last listed';

-- Review rounds once each by resolved repository ID, PR, seat session and round: `quest review --accept` reposts a
-- round under its repository's name then, which keys apart in review_rounds once the repository is renamed.
CREATE OR REPLACE VIEW v_review_rounds AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_rounds FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, harness, session, round
COMMENT 'Review rounds, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, session and round';

CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

-- Each session's share of cost on each PR it worked on, by the repository ID its sender carried, else the one its name
-- resolved to when it was read.
CREATE OR REPLACE VIEW v_session_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	s.harness AS harness, s.session AS session, s.repository AS repository,
	if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS repository_id,
	arrayJoin(s.pulls) AS number, s.cost / length(s.pulls) AS cost, s.cost_complete AS cost_complete, s.role AS role,
	s.size AS size, s.model AS model, s.effort AS effort, s.arm AS arm, s.cohort AS cohort, s.start AS start, s.end AS end,
	s.host AS host
FROM v_priced_sessions AS s
WHERE notEmpty(s.pulls)
COMMENT 'One row per (session, PR), cost = the session''s share on that PR; repository_id is 0 for a name no evidence resolves';

-- Each pool's day: weekly burn (five-hour and scoped windows excluded), its full-capacity $ at each reading's own price,
-- realized seat $ (each seat's monthly price prorated over the day's calendar month, counted once per seat and split
-- over the pools it supplies by their weekly burn, evenly on a day with none), and the API list-price $ of sessions on
-- the pool's harness (agy split by model family). Sessions name no seat, so the join is pool-wide. An unpriced seat
-- leaves the pool's $ NULL rather than partial, as does an agy session's cost its models leave unattributed for API $
-- completeness. `coverage` is the share of the day's five-minute ticks with a weekly reading of the pool's seats.
CREATE OR REPLACE VIEW v_subscription_cost AS
WITH
	weekly AS (
		SELECT toDate(at) AS day, provider, pool, account, sum(ifNull(delta_percent, 0)) AS burn,
			countIf(delta_percent IS NULL AND boundary != 'first') AS unknown_intervals, countIf(gap) AS gaps,
			if(countIf(delta_percent > 0 AND monthly_usd IS NULL) = 0, sum(ifNull(capacity_usd, 0)), NULL) AS capacity,
			uniqExact(toStartOfFiveMinutes(at)) / 288 AS coverage, countIf(monthly_usd IS NULL) AS unpriced,
			sum(ifNull(monthly_usd, 0)) AS price_sum, count(monthly_usd) AS priced
		FROM v_subscription_quota WHERE window = 'seven_day'
		GROUP BY day, provider, pool, account
	),
	-- A seat's day costs its average price over its readings in every pool, once, split over those pools.
	pools AS (
		SELECT day, provider, pool, account, burn, unknown_intervals, gaps, capacity, coverage,
			if(sum(unpriced) OVER seat = 0,
				sum(price_sum) OVER seat / sum(priced) OVER seat / toDayOfMonth(toLastDayOfMonth(day)), NULL)
			* if(sum(burn) OVER seat > 0, burn / sum(burn) OVER seat, 1 / count() OVER seat) AS seat_share
		FROM weekly
		WINDOW seat AS (PARTITION BY day, provider, account)
	),
	api AS (
		SELECT toDate(start) AS day,
			multiIf(harness = 'codex', 'codex', harness = 'claude', 'claude',
				harness = 'agy' AND startsWith(ifNull(tupleElement(part, 1), ''), 'gemini'), 'gemini',
				harness = 'agy' AND tupleElement(part, 1) IS NOT NULL, 'antigravity_claude_gpt', '') AS pool,
			sum(tupleElement(part, 2)) AS api_usd, min(complete) AS api_complete
		FROM (
			WITH arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
			SELECT start, harness, cost_complete AND (harness != 'agy' OR cost <= recorded + 1e-9) AS complete,
				arrayConcat(arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'cost') * scale), models),
					[(NULL, greatest(0, cost - recorded))]) AS parts
			FROM v_priced_sessions WHERE harness IN ('codex', 'claude', 'agy')
		) ARRAY JOIN parts AS part
		GROUP BY day, pool
		HAVING pool != ''
	)
SELECT p.day AS day, provider, p.pool AS pool, count() AS accounts, sum(burn) AS weekly_burn_percent,
	if(count(capacity) = count(), sum(ifNull(capacity, 0)), NULL) AS capacity_usd,
	if(count(seat_share) = count(), sum(ifNull(seat_share, 0)), NULL) AS seat_usd,
	-- A pool-day no session ran on joins nothing: zero API $, completely priced.
	ifNull(any(a.api_usd), 0) AS api_usd, countIf(a.pool != '') = 0 OR any(a.api_complete) AS api_complete,
	api_usd / nullIf(seat_usd, 0) AS api_per_usd,
	avg(coverage) AS coverage, sum(gaps) AS gaps, sum(unknown_intervals) AS unknown_intervals
FROM pools AS p
LEFT JOIN api AS a ON a.day = p.day AND a.pool = p.pool
GROUP BY day, provider, pool
COMMENT 'Subscription pools per day: weekly burn, full-capacity and realized seat $, API list-price $ of the pool''s sessions, and realized API $ per $1';

-- Each writing session's spend on each model, by the repository ID its sender carried, else the one its name resolved
-- to when it was read, so `quest review` and `quest writer` find a renamed repository's writers under its ID.
CREATE OR REPLACE VIEW v_writer_spend AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT harness, session, start, arm, cohort, pulls, tupleElement(m, 'model') AS model, tupleElement(m, 'effort') AS effort,
	tupleElement(m, 'cost') AS cost, repository,
	if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM v_sessions
LEFT ARRAY JOIN models AS m
WHERE role IN ('implementing', 'iterating')
COMMENT 'Implementing and iterating sessions'' spend per model, by resolved repository ID (`id`, else its name as `unresolved`); `cost` is the session''s whole spend on the model, over all its `pulls`';

-- Pick a complete snapshot before joining its inputs, including snapshots with no rows.
CREATE OR REPLACE VIEW ui_release_propagation AS
WITH latest AS (
	SELECT repository_id, argMax(commit_sha, (pushed_at, ingested_at)) AS tip
	FROM repo_pin_snapshots FINAL GROUP BY repository_id
), stable AS (
	SELECT repository_id, tag, commit_sha, published_at
	FROM releases FINAL WHERE NOT prerelease
	ORDER BY published_at DESC, tag DESC LIMIT 1 BY repository_id
)
SELECT p.repository_id AS repository_id, consumer.shown AS repository, p.input_name AS input_name,
	p.locked_rev AS locked_rev, p.locked_ref AS locked_ref, p.upstream_repository AS upstream_repository,
	s.tag AS tag, s.commit_sha AS release_sha, s.published_at AS published_at,
	toBool(p.locked_rev = s.commit_sha) AS current,
	if(current, 0, greatest(0, dateDiff('second', s.published_at, now()))) AS lag_seconds
FROM repo_pins AS p FINAL
INNER JOIN latest AS l ON l.repository_id = p.repository_id AND l.tip = p.commit_sha
INNER JOIN v_repositories AS consumer ON consumer.repository_id = p.repository_id
INNER JOIN v_name_holders AS upstream ON upstream.name = p.upstream_repository
INNER JOIN stable AS s ON s.repository_id = upstream.repository_id
WHERE consumer.admitted;

-- The views below look repositories up through one row instead of joins, each of which costs a hash table per thread.
CREATE OR REPLACE VIEW v_repository_lookup AS
SELECT
	(SELECT mapFromArrays(groupArray(repository_id), groupArray(shown)) FROM v_repositories) AS names,
	(SELECT groupArray(repository_id) FROM v_repositories WHERE admitted) AS admitted,
	(SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
COMMENT 'One row: each repository ID''s shown name, the admitted IDs, and each name''s holder now; views show an ID no evidence names under the name its row was written with, marked with its ID while another holds that name';

CREATE OR REPLACE VIEW v_workflow_ingestion_coverage AS
SELECT a.repository_id AS repository_id, a.shown AS repository,
	j.jobs_latest_at AS jobs_latest_at, j.jobs_observed_at AS jobs_observed_at,
	r.runs_latest_at AS runs_latest_at, r.runs_observed_at AS runs_observed_at
FROM v_repositories AS a
LEFT JOIN (
	SELECT repository_id, maxOrNull(ingested_at) AS jobs_latest_at,
		max(coalesce(completed_at, started_at, created_at)) AS jobs_observed_at
	FROM workflow_jobs FINAL GROUP BY repository_id
) AS j ON a.repository_id = j.repository_id
LEFT JOIN (
	SELECT repository_id, maxOrNull(ingested_at) AS runs_latest_at,
		max(coalesce(updated_at, created_at)) AS runs_observed_at
	FROM workflow_runs FINAL GROUP BY repository_id
) AS r ON a.repository_id = r.repository_id
WHERE a.admitted
COMMENT 'Latest workflow arrivals and source times for every admitted repository, NULL where unseen';

-- Each review run's disputes under its repository's current name, resolved by ID as v_pr_review_rounds resolves rounds,
-- so PR Detail finds a renamed repository's runs.
CREATE OR REPLACE VIEW ui_pr_disputes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT multiIf(r.id = 0, r.repository, mapContains(names, r.id), names[r.id],
		holders[r.repository] IN (0, r.id), r.repository, concat(r.repository, ' (id ', toString(r.id), ')')) AS repository,
	r.number AS number, toString(r.head) AS head, r.run AS run, r.tier AS tier, r.outcome AS outcome,
	r.disputes AS disputes, r.ingested_at AS ingested_at
FROM (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_runs FINAL
	-- A run reposted under a renamed repository's new name resolves to the same ID; keep its latest post, then drop it
	-- if that post has no disputes, so an older post's disputes never outlive it.
	ORDER BY ingested_at DESC LIMIT 1 BY id, if(id = 0, repository, ''), number, head, run
) AS r
WHERE r.disputes != '[]'
COMMENT 'Dashboard: each review run''s disputes, under its repository''s current name';

-- No reliable clock on review posts. Fold each round and its run outcome into its seat's session.
-- Roundless runs and rounds without session telemetry have no timeline instant.
CREATE OR REPLACE VIEW ui_pr_timeline AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(name, instant) -> tupleElement(arrayLast(x -> tupleElement(x, 1) <= instant, aliases[name]), 2) AS resolve,
rounds AS (
	SELECT r.harness AS harness, r.session AS session, r.id AS id, r.unresolved AS unresolved, r.number AS number,
		arrayStringConcat(arraySort(groupArray(concat(r.seat, ' round ', toString(r.round), ' ', u.outcome,
			', score ', ifNull(toString(r.score), '—'), ', ', toString(r.findings), ' findings'))), '; ') AS summary
	FROM v_review_rounds AS r
	LEFT JOIN v_review_runs AS u ON (r.id, r.unresolved, r.number, r.head, r.run) = (u.id, u.unresolved, u.number, u.head, u.run)
	GROUP BY r.harness, r.session, r.id, r.unresolved, r.number
), reviewed AS (
	SELECT harness, session, groupArray((id, unresolved, number)) AS reviewed_keys, groupArray(summary) AS summaries
	FROM rounds GROUP BY harness, session
), events AS (
	SELECT tupleElement(k, 1) AS id, if(id = 0, tupleElement(k, 2), posted) AS seen,
		tupleElement(k, 3) AS number, 'session' AS kind, start AS at, greatest(start, end) AS end_at, duration_ms,
		concat(harness, ' ', ifNull(model, ''), ' ', ifNull(effort, '')) AS actor, role AS status,
		concat(session, ' · ', if(complete, '', '≥'), '$', toString(round(cost, 4)),
			' · waits ', if(tupleElement(timing, 'wait_ms') IS NULL, 'unknown',
				concat(toString(assumeNotNull(tupleElement(timing, 'wait_ms'))), ' ms ',
					arrayStringConcat(arrayMap(kind -> concat(kind, ' ', toString(by_kind[kind]), ' ms'),
						arraySort(mapKeys(by_kind))), ', '))),
			' ', summaries[indexOf(reviewed_keys, k)]) AS detail
	FROM (
		SELECT s.harness AS harness, s.session AS session, s.start AS start, s.end AS end, s.duration_ms AS duration_ms,
			s.model AS model, s.effort AS effort, s.role AS role, s.complete AS complete, s.cost AS cost, s.timing AS timing,
			tupleElement(s.timing, 'waits_by_kind_ms') AS by_kind, s.repository AS posted,
			r.reviewed_keys AS reviewed_keys, r.summaries AS summaries,
			if(s.repository_id != 0, s.repository_id, resolve(s.repository, s.named_at)) AS own,
			arrayDistinct(arrayConcat(arrayMap(n -> (own, if(own = 0, s.repository, ''), n), s.pulls), r.reviewed_keys)) AS keys
		FROM sessions AS s FINAL LEFT JOIN reviewed AS r ON s.harness = r.harness AND s.session = r.session
	) ARRAY JOIN keys AS k
	UNION ALL
	SELECT if(s.repository_id != 0, s.repository_id, resolve(s.repository, s.named_at)), s.repository, n,
		'gate', g.start, g.end, toUInt64(greatest(0, dateDiff('millisecond', g.start, g.end))), g.host,
		if(g.cancelled, 'cancelled', concat('exit ', toString(g.exit))),
		concat(g.command, ' · admission ', toString(greatest(0, dateDiff('millisecond', g.start, ifNull(g.admitted, g.end)))), ' ms')
	FROM host_gate_runs AS g FINAL
	INNER JOIN (SELECT harness, session, repository_id, repository, named_at, arrayJoin(arrayDistinct(pulls)) AS n FROM sessions FINAL) AS s
		ON g.harness = s.harness AND g.session = s.session
	WHERE g.repository IS NULL OR g.repository = s.repository
	UNION ALL
	-- One row per question, its `duration_ms` the answer wait, which questions batched into one dialog share. The recorded
	-- instant is the answer.
	SELECT resolve(repository, at), repository, assumeNotNull(number), 'decision', at, NULL, answer_ms, model,
		if(surfaced, ifNull(answer, 'asked'), 'unasked'), title
	FROM decisions FINAL WHERE number IS NOT NULL
	UNION ALL
	SELECT if(repository_id != 0, repository_id, resolve(repository, at)), repository, number, 'queue', at, NULL,
		duration_ms, host, state, ifNull(reason, '')
	FROM queue_events FINAL
	UNION ALL
	-- Branches can be reused. Squashed queue candidates without a PR number remain unattributed.
	SELECT resolve(repository, started_at), repository, assumeNotNull(number), 'ci', started_at, ended_at,
		duration_ms, host, status, concat(workflow, ' ', job)
	FROM ci_runs FINAL WHERE number IS NOT NULL
	UNION ALL
	SELECT resolve(repository, at), repository, number, 'pull', at, NULL, NULL, actor, action, concat(event, ' ', review_state)
	FROM pull_events FINAL
)
SELECT multiIf(id = 0, seen, mapContains(names, id), names[id], holders[seen] IN (0, id), seen,
		concat(seen, ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, number, kind, at, end_at, duration_ms, actor, status, detail
FROM events
ORDER BY at, kind, end_at, actor, status, detail, duration_ms
COMMENT 'Dashboard: PR events by observed time, including each session once per PR';

-- 0023's ui_prompt_cache adding gpt-6.3-astra at GPT-6.2 Astra's $7.6/1M cache-read delta.
CREATE OR REPLACE VIEW ui_prompt_cache AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.3-astra', 7.6, 'gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-6', 3.8, 'claude-sonnet-5-6', 1.9, 'claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
		'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5, 'claude-opus-4-6', 4.5,
		'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9) AS claude
SELECT days, host, id AS repository_id,
	multiIf(id = 0, unresolved, mapContains(names, id), names[id], concat(argMax(posted, end), ' (id ', toString(id), ')'))
		AS repository,
	harness, model, sum(read_tokens) AS cache_read_tokens,
	sumIf(read_tokens, rate = 0) AS unpriced_cache_read_tokens,
	sumOrNullIf(read_tokens * rate / 1000000, rate > 0) AS estimated_savings_usd,
	sumIf(read_tokens, rate = 0) = 0 AS estimated_savings_usd_complete
FROM (
	SELECT end, host, repository AS posted,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, posted, '') AS unresolved, harness, m.model AS model, m.cache_read AS read_tokens,
		multiIf(harness = 'codex', codex[ifNull(m.model, '')], harness = 'claude', claude[ifNull(m.model, '')], 0) AS rate
	FROM sessions FINAL ARRAY JOIN models AS m WHERE m.cache_read > 0 AND end >= now64(3) - INTERVAL 30 DAY AND end <= now64(3)
) ARRAY JOIN [1, 7, 30] AS days
WHERE end >= now64(3) - toIntervalDay(days)
GROUP BY days, host, id, unresolved, harness, model
COMMENT 'Dashboard: cached input tokens and estimated savings per window, host, repository ID, harness and model';

CREATE OR REPLACE VIEW ui_queue AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names
SELECT days, toDate(at) AS day, id AS repository_id, repository, base, state, reason,
	count() AS events, sum(duration_ms) AS duration_sum, count(duration_ms) AS durations
FROM (
	SELECT q.id AS id,
		multiIf(q.id = 0, q.posted, mapContains(names, q.id), names[q.id], concat(q.posted, ' (id ', toString(q.id), ')'))
			AS repository,
		q.base AS base, q.state AS state, q.reason AS reason, q.at AS at, q.duration_ms AS duration_ms
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
			repository AS posted, base, state, reason, at, duration_ms
		FROM queue_events FINAL
	) AS q
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, id, repository, base, state, reason
COMMENT 'Dashboard: queue transitions per window, day, repository, base, state, and drop reason';

-- Look back before filtering to the reporting window: a candidate can enter a state before the window opens.
CREATE OR REPLACE VIEW ui_queue_timings AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names,
observed AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
		repository AS posted, base, number, candidate, at, state, duration_ms, ingested_at
	FROM queue_events FINAL
), transitions AS (
	SELECT id, posted, base, at, state, duration_ms,
		lagInFrame(state) OVER (PARTITION BY id, if(id = 0, posted, ''), base, number, candidate ORDER BY at, ingested_at) AS previous
	FROM observed
), measured AS (
	SELECT id, multiIf(id = 0, posted, mapContains(names, id), names[id], concat(posted, ' (id ', toString(id), ')')) AS repository,
		base, at, state,
		if(previous = 'queued' AND state IN ('testing', 'dropped'), duration_ms, NULL) AS wait_ms,
		if(previous = 'testing' AND state IN ('landed', 'dropped'), duration_ms, NULL) AS build_ms
	FROM transitions
)
SELECT days, if(days = 30, toStartOfDay(at), toStartOfHour(at)) AS hour, toDate(hour) AS day,
	id AS repository_id, repository, base, countIf(state = 'landed') AS landed, countIf(state = 'dropped') AS dropped,
	avgOrNull(wait_ms) AS mean_wait_ms, quantileExactInclusiveOrNull(0.5)(wait_ms) AS p50_wait_ms,
	quantileExactInclusiveOrNull(0.95)(wait_ms) AS p95_wait_ms, maxOrNull(wait_ms) AS max_wait_ms,
	avgOrNull(build_ms) AS mean_build_ms, quantileExactInclusiveOrNull(0.5)(build_ms) AS p50_build_ms,
	quantileExactInclusiveOrNull(0.95)(build_ms) AS p95_build_ms, maxOrNull(build_ms) AS max_build_ms
FROM measured ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, hour, id, repository, base
COMMENT 'Queue outcomes and durations by previous state, hourly or daily over 30 days';

-- 0023's ui_reviewers with subscription-effective cost alongside API list-price cost.


-- Each breakage report with the repository IDs its names resolve to at `named_at`, unless the report carried them.
-- A report is pending until evidence resolves every repository it names, then admitted only while the App holds its
-- culprit's repository and any fix's under an internal owner. A replaced fix outside them is dropped, not the report.
CREATE OR REPLACE VIEW v_breakage_references AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT admitted FROM v_repository_lookup) AS admitted
SELECT repository, if(r.repository_id != 0, r.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS repository_id,
	incident, sender, fix_repository,
	if(fix = 0, 0, if(r.fix_repository_id != 0, r.fix_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[fix_repository]), 2))) AS fix_repository_id, fix,
	culprit, culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers, found, reviewer, severity,
	replaces_repository,
	if(replaces IS NULL, 0, if(r.replaces_repository_id != 0, r.replaces_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[ifNull(replaces_repository, '')]), 2))) AS replaces_repository_id,
	replaces, at, named_at, ingested_at,
	(r.repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[repository]))) > 1)
		OR (fix != 0 AND r.fix_repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[fix_repository]))) > 1)
		OR (replaces IS NOT NULL AND r.replaces_repository_id = 0
			AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[ifNull(replaces_repository, '')]))) > 1) AS ambiguous,
	multiIf(repository_id = 0 OR (fix != 0 AND fix_repository_id = 0), 'pending',
		has(admitted, repository_id) AND (fix = 0 OR has(admitted, fix_repository_id)), 'admitted', 'excluded') AS state,
	replaces IS NOT NULL AND has(admitted, replaces_repository_id) AS replaces_admitted
FROM breakage_reports AS r FINAL
COMMENT 'Each breakage report with its resolved repository IDs: state is pending, admitted or excluded; ambiguous marks a name more than one repository went by';

-- 0006's burndown, by repository ID across its names, under its current name.
CREATE OR REPLACE VIEW v_burndown AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
daily AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		toDate(pushed_at) AS day, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	GROUP BY repository_id, unresolved, day
),
counts AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, q.milestone AS milestone, d.day AS day,
		count() AS quests, countIf(q.state = 'ready') AS ready, countIf(q.state = 'claimed') AS claimed
	FROM daily AS d
	INNER JOIN quest_snapshots AS q FINAL
		ON q.repository_id = d.repository_id AND if(q.repository_id = 0, q.repository, '') = d.unresolved
			AND q.commit = d.commit AND q.pushed_at = d.at
	WHERE q.kind = 'quest'
	GROUP BY repository_id, unresolved, milestone, day
),
-- Every day with a push from each milestone's first, so a day it has no quests reads as 0 rather than missing.
grid AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, d.seen AS seen, f.milestone AS milestone,
		d.day AS day
	FROM daily AS d
	INNER JOIN (
		SELECT repository_id, unresolved, milestone, min(day) AS since FROM counts GROUP BY repository_id, unresolved, milestone
	) AS f ON f.repository_id = d.repository_id AND f.unresolved = d.unresolved
	WHERE d.day >= f.since
),
filled AS (
	SELECT g.repository_id AS repository_id, g.unresolved AS unresolved, g.seen AS seen, g.milestone AS milestone,
		g.day AS day, c.quests AS quests, c.ready AS ready, c.claimed AS claimed
	FROM grid AS g
	LEFT JOIN counts AS c ON c.repository_id = g.repository_id AND c.unresolved = g.unresolved
		AND c.milestone = g.milestone AND c.day = g.day
)
SELECT multiIf(repository_id = 0, seen, mapContains(names, repository_id), names[repository_id],
		holders[seen] IN (0, repository_id), seen, concat(seen, ' (id ', toString(repository_id), ')')) AS repository,
	milestone, day, quests, ready, claimed,
	toInt64(quests) - lagInFrame(toInt64(quests), 1, toInt64(quests)) OVER (PARTITION BY repository_id, unresolved, milestone ORDER BY day ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS delta
FROM filled
COMMENT 'Daily quest counts per milestone of unarchived repositories (days with a main push since its first), delta vs the previous such day';

-- Expand `v_claims` (from 0052) so trusted queue landings free surviving claim branches whether the PR head stayed at
-- `candidate` or moved to the recorded landed `commit`. Keep exact SHA matching here (never the telemetry time window).
CREATE OR REPLACE VIEW v_claims AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
landed AS (
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate AS sha
	FROM queue_landings FINAL
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, assumeNotNull(commit) AS sha
	FROM queue_landings FINAL
	WHERE commit IS NOT NULL
),
trunks AS (
	SELECT repository_id, unresolved, argMax(default_branch, observed) AS trunk
	FROM (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, default_branch, updated_at AS observed
		FROM pulls FINAL WHERE default_branch IS NOT NULL
		UNION ALL
		SELECT repository_id, '' AS unresolved, default_branch, at AS observed
		FROM repository_names FINAL WHERE default_branch IS NOT NULL
	)
	GROUP BY repository_id, unresolved
)
-- The claim's open PR, linked unless its repository's name is marked, else its claim branch.
SELECT repository, repository_id, unresolved, quest,
	if(tupleElement(claim, 1) = 1, tupleElement(claim, 3), if(position(repository, ' ') = 0,
		concat('https://github.com/', repository, '/pull/', toString(tupleElement(claim, 2))), NULL)) AS claim_url
FROM (
SELECT multiIf(repository_id = 0, any(seen), mapContains(names, repository_id), names[repository_id],
		holders[any(seen)] IN (0, repository_id), any(seen), concat(any(seen), ' (id ', toString(repository_id), ')')) AS repository,
	repository_id, unresolved, quest, argMin((priority, number, head_ref), (priority, opened_at, number)) AS claim
FROM (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		assumeNotNull(quest) AS quest, head_ref, 0 AS priority, opened_at, number
	FROM pulls FINAL
	WHERE state = 'open' AND quest IS NOT NULL
		AND (repository_id, if(repository_id = 0, repository, ''), base, number, head_sha) NOT IN landed
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		concat(head_ref, '.md') AS quest, head_ref, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository_id, if(repository_id = 0, repository, ''), head_ref, head_sha) NOT IN (
		SELECT p.repository_id, p.unresolved, p.head_ref, p.head_sha
		FROM (
			SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, head_ref, head_sha, base, number,
				state, default_branch
			FROM pulls FINAL
			WHERE if(head_repository_id != 0, head_repository_id = repository_id, head_repository = repository)
		) AS p
		LEFT JOIN trunks AS t ON t.repository_id = p.repository_id AND t.unresolved = p.unresolved
		WHERE p.base = coalesce(p.default_branch, t.trunk)
			AND (p.state = 'merged' OR (p.repository_id, p.unresolved, p.base, p.number, p.head_sha) IN landed)
	)
)
GROUP BY repository_id, unresolved, quest
)
COMMENT 'Live open PR and branch-only quest claims by repository ID, under the repository''s current name; unresolved holds the name of a row without an ID';

-- Keep days for partial weeks. Sum the counts before computing rates, especially across categories:
-- local choices never carry the category of a surfaced question.
CREATE OR REPLACE VIEW v_decision_convergence AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT toMonday(at) AS week, toDate(at) AS day, id AS repository_id,
	multiIf(mapContains(names, id), names[id], holders[posted] = 0, posted, concat(posted, ' (id 0)')) AS repository,
	role, harness, model, effort, rules_version, category,
	countIf(asked) AS surfaced, countIf(asked AND answer IS NOT NULL) AS answered,
	countIf(asked AND answer = 'agreed') AS agreed, countIf(asked AND answer = 'other-option') AS other_option,
	countIf(asked AND answer = 'override') AS override, countIf(NOT asked) AS unasked
FROM (
	SELECT repository AS posted, tupleElement(arrayLast(x -> x.1 <= at, aliases[repository]), 2) AS id,
		at, role, harness, model, effort, rules_version, category, surfaced AS asked, answer
	FROM (
		SELECT *, row_number() OVER (PARTITION BY repository, harness, session, dialog_id ORDER BY ordinal) AS place
		FROM decisions FINAL
	)
	-- A resumed or forked session's transcript repeats its parent's dialogs, so count each question of a dialog once.
	ORDER BY at, session
	LIMIT 1 BY repository, harness, place, ifNull(dialog_id, concat(session, ' ', toString(asked), ' ', toString(ordinal)))
)
GROUP BY week, day, repository_id, repository, role, harness, model, effort, rules_version, category
COMMENT 'Daily decision counts, each question of a dialog once across resumed sessions. Divide outcomes by answered, and unasked by surfaced plus unasked across categories';

-- 0016's review rounds, once each by the repository ID its post carried, else its name as of when it was read, under
-- the repository's shown name, so a rename keeps a PR's rounds and a reused name never shows them.
CREATE OR REPLACE VIEW v_pr_review_rounds AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT multiIf(r.id = 0, r.repository, mapContains(names, r.id), names[r.id],
		holders[r.repository] IN (0, r.id), r.repository, concat(r.repository, ' (id ', toString(r.id), ')')) AS repository, r.number AS number,
	toString(r.head) AS head, r.run AS run, r.harness AS harness, r.session AS session, r.model AS model,
	r.effort AS effort, r.seat AS seat, r.round AS round, r.score AS score, r.findings AS findings,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url
FROM v_review_rounds AS r
COMMENT 'Each recorded PR review round with its seat, model, score, and finding count';

CREATE OR REPLACE VIEW v_pulls AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT p.repository_id AS repository_id,
	multiIf(p.repository_id = 0, p.repository, mapContains(names, p.repository_id), names[p.repository_id],
			holders[p.repository] IN (0, p.repository_id), p.repository, concat(p.repository, ' (id ', toString(p.repository_id), ')')) AS repository,
	p.number AS number, p.title AS title, p.state AS state, p.draft AS draft, p.auto_merge AS auto_merge, p.merge_queue AS merge_queue,
	p.head_repository AS head_repository, p.head_repository_id AS head_repository_id, p.head_ref AS head_ref,
	p.head_sha AS head_sha, p.base AS base, p.author AS author, p.quest AS quest, p.size AS size,
	p.afk_unsure AS afk_unsure, p.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', p.wait_items) AS maintainer_waiting,
	if(empty(p.wait_items), p.waits, arrayMap(w -> tupleElement(w, 'text'), p.wait_items)) AS waits,
	length(waits) AS waiting,
	p.body AS body, p.opened_at AS opened_at, p.merged_at AS merged_at, p.closed_at AS closed_at, p.updated_at AS updated_at
FROM pulls AS p FINAL
COMMENT 'Each PR once per repository ID, under its repository''s current name';

CREATE OR REPLACE VIEW v_alert_funnel AS
SELECT c.*,
	-- A person's fix often posts nothing, so a later cycle of the same failure resolving also ends an escalation, as
	-- does its PR closing: the one a queue alert says was dropped, else the fix's.
	toBool(isNotNull(c.escalated_at)
		AND ifNull(max(c.resolved_at) OVER (PARTITION BY c.repository, c.key) < c.escalated_at, true)
		AND ifNull(p.closed_at < c.escalated_at, true)) AS active_escalation
FROM (
	SELECT repository, id, any(key) AS key,
		-- A red suite shares its key, and so its cycle, with that run's own CI alert.
		argMin(source, at) AS source, argMin(title, at) AS title, argMin(host, at) AS host, min(at) AS opened_at,
		countIf(action = 'received') AS received, countIf(action = 'deduped') AS deduped,
		countIf(action = 'started') AS started, countIf(action = 'followed_up') AS followed_up,
		countIf(action = 'retried') AS retried, countIf(action = 'fallback_discord') AS fallbacks,
		argMax(thread_id, at) AS thread_id, argMax(model, at) AS model, argMax(pr, at) AS pr,
		minIfOrNull(at, action = 'pr_opened') AS pr_opened_at, minIfOrNull(at, action = 'pr_merged') AS pr_merged_at,
		maxIfOrNull(at, action = 'escalated') AS escalated_at,
		argMaxIf(reason, at, action = 'escalated') AS escalation_reason,
		arrayFirstOrNull(t -> ifNull(t >= escalated_at, true),
			arraySort(groupArrayIf(at, action IN ('resolved_ops', 'pr_merged')))) AS resolved_at,
		toBool(isNotNull(resolved_at) AND isNull(escalated_at)) AS autonomous,
		dateDiff('millisecond', opened_at, resolved_at) AS resolve_ms
	FROM alerts FINAL
	GROUP BY repository, id
) AS c
LEFT JOIN (SELECT repository, number, closed_at FROM v_pulls WHERE state != 'open') AS p
	ON p.repository = c.repository
	AND p.number = if(c.source = 'queue', toUInt32OrZero(extract(c.key, ':([0-9]+)$')), ifNull(c.pr, 0))
COMMENT 'One row per alert cycle: its stages, when it was resolved after any escalation, and whether no person was needed';

CREATE OR REPLACE VIEW ui_alert_health AS
SELECT days, source, repository, count() AS alerts, sum(received) AS posts, sum(deduped) AS deduped_posts,
	100 * deduped_posts / nullIf(posts, 0) AS dedupe_pct,
	countIf(started > 0) AS started_alerts, countIf(retried > 0) AS retried_alerts, countIf(fallbacks > 0) AS fallback_alerts,
	countIf(isNotNull(pr_opened_at)) AS prs_opened, countIf(isNotNull(pr_merged_at)) AS prs_merged,
	countIf(isNotNull(resolved_at)) AS resolved, countIf(autonomous) AS auto_resolved,
	100 * auto_resolved / alerts AS auto_resolved_pct,
	countIf(isNotNull(escalated_at)) AS escalated, 100 * escalated / alerts AS escalated_pct,
	quantileExactInclusiveOrNull(0.5)(resolve_ms) AS mttr_p50_ms, quantileExactInclusiveOrNull(0.95)(resolve_ms) AS mttr_p95_ms
FROM v_alert_funnel ARRAY JOIN [1, 7, 30] AS days
WHERE opened_at >= now64(3) - toIntervalDay(days)
GROUP BY GROUPING SETS ((days, source, repository), (days))
COMMENT 'Dashboard: alerts opened in each window by source and repository; the row with neither is the window''s total';

CREATE OR REPLACE VIEW v_workflow_jobs AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT admitted FROM v_repository_lookup) AS admitted
SELECT names[j.repository_id] AS repository, j.*, r.workflow_path AS workflow_path, r.event AS event
FROM (
	WITH (toUInt8(w.status), w.ingested_at) AS state_rank
	SELECT repository_id, run_id, run_attempt, job_id,
		argMax(workflow_name, state_rank) AS workflow_name, argMax(job_name, state_rank) AS job_name,
		argMax(head_branch, state_rank) AS head_branch, argMax(status, state_rank) AS status,
		argMaxIf(conclusion, state_rank, conclusion IS NOT NULL) AS conclusion,
		argMaxIf(created_at, state_rank, created_at IS NOT NULL) AS created_at,
		argMaxIf(started_at, state_rank, started_at IS NOT NULL) AS started_at,
		argMaxIf(completed_at, state_rank, completed_at IS NOT NULL) AS completed_at,
		argMaxIf(runner_group_name, state_rank, runner_group_name IS NOT NULL) AS runner_group_name,
		argMaxIf(runner_name, state_rank, runner_name IS NOT NULL) AS runner_name,
		argMax(labels, state_rank) AS labels, argMax(html_url, state_rank) AS html_url,
		argMax(delivery, state_rank) AS delivery, max(ingested_at) AS ingested_at
	FROM workflow_jobs AS w
	GROUP BY repository_id, run_id, run_attempt, job_id
) AS j LEFT JOIN workflow_runs AS r FINAL
	ON j.repository_id = r.repository_id AND j.run_id = r.run_id AND j.run_attempt = r.run_attempt
WHERE has(admitted, j.repository_id)
COMMENT 'One job per admitted repository and exact workflow attempt, including jobs awaiting run metadata';

CREATE OR REPLACE VIEW ui_burndown AS
SELECT days, day, repository, milestone, quests AS open_quests
FROM v_burndown ARRAY JOIN [1, 7, 30] AS days
WHERE day BETWEEN toDate(now64(3) - toIntervalDay(days), 'UTC') AND toDate(now64(3), 'UTC')
COMMENT 'Dashboard: open quests per window, milestone, and day';

CREATE OR REPLACE VIEW ui_pr_review_rounds AS
SELECT * FROM v_pr_review_rounds
COMMENT 'Dashboard: per-PR review rounds';

-- Both joins need only ID-keyed pull metadata. Read pulls FINAL without building the display name maps.
CREATE OR REPLACE VIEW v_folded_breakages AS
WITH
	(SELECT names FROM v_repository_lookup) AS names, (SELECT admitted FROM v_repository_lookup) AS admitted,
	inputs AS (
		WITH (repository_id, '', culprit, fix_repository_id, fix) AS pair_key,
			(repository_id, incident, if(incident = '', culprit, 0), if(incident = '', fix_repository_id, 0),
				if(incident = '', fix, 0)) AS row_key
		SELECT repository_id, incident, fix_repository_id, fix, culprit, found, reviewer, severity, at,
			if(replaces_admitted, (replaces_repository_id, replaces), (0::UInt64, CAST(NULL, 'Nullable(UInt32)')))
				AS replacement,
			culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers,
			sender, ingested_at, toDateTime64(0, 9, 'UTC') AS corrected_at
		FROM v_breakage_references
		-- Only an explicit pair target can also suppress named reports of that pair.
		-- A link to no PR is left out before folding, so it never displaces another report of its incident.
		-- The reported view keeps it, so the override command can still correct it.
		WHERE state = 'admitted'
			AND (NOT {corrected:Bool}
				OR (repository_id, culprit) NOT IN (SELECT repository_id, number FROM culprit_pulls FINAL WHERE missing))
			AND (NOT {corrected:Bool} OR (
			NOT arrayExists(key -> key IN (SELECT key FROM v_breakage_override_effects),
				[(row_key, false), (row_key, true)])
			AND pair_key NOT IN (SELECT source FROM v_latest_breakage_overrides WHERE source.2 = '')
		))
		UNION ALL
		SELECT repository_id, incident, fix_repository_id, fix, culprit, found, reviewer, severity, at,
			if(has(admitted, replaces_repository_id), (replaces_repository_id, replaces),
				(0::UInt64, CAST(NULL, 'Nullable(UInt32)'))),
			culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers,
			0::UInt64, toDateTime64(0, 3, 'UTC'), written_at
		FROM v_breakage_override_effects
		WHERE {corrected:Bool} AND replacement AND has(admitted, repository_id)
			AND (fix = 0 OR has(admitted, fix_repository_id))
	),
	reports AS (
		SELECT r.repository_id AS repository_id, r.incident AS incident, r.fix_repository_id AS fix_repository_id,
			r.fix AS fix, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			r.corrected_at != 0 AS corrected, r.replacement AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.corrected_at, r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at),
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.sender, r.fix_repository_id, r.fix, r.culprit,
				r.at) AS rank
		FROM inputs AS r
		LEFT JOIN pulls AS p FINAL ON p.repository_id = r.fix_repository_id AND p.number = r.fix
	),
	-- Carry each named incident's winning pair on its reports instead of joining a second copy of reports.
	-- Bare reports nominate their own pair, but only a named incident with a complete pair can absorb them.
	choices AS (
		SELECT *,
			if(incident = '', culprit, argMaxIf(culprit, rank, corrected OR culprit != 0) OVER by_incident) AS choice,
			if(incident = '', (fix_repository_id, fix),
				argMaxIf((fix_repository_id, fix), rank, corrected OR fix != 0) OVER by_incident) AS pair
		FROM reports
		WINDOW by_incident AS (PARTITION BY repository_id, incident)
	),
	grouped AS (
		SELECT * EXCEPT incident,
			if(incident = '' AND NOT corrected,
				minIf(incident, incident != '' AND choice != 0 AND pair.2 != 0)
					OVER (PARTITION BY repository_id, choice, pair), incident) AS incident
		FROM choices
	),
	folded AS (
		SELECT repository_id, incident,
			argMaxIf((fix_repository_id, fix, replacement), rank, corrected OR fix != 0) AS owner,
			argMaxIf(culprit, rank, corrected OR culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, corrected OR found IS NOT NULL) AS finder,
			tupleElement(argMaxIf(tuple(severity), rank, corrected OR severity IS NOT NULL), 1) AS latest_severity,
			max(tupleElement(rank, 1)) AS correction_at,
			if(correction_at != 0, argMaxIf(at, rank, corrected), min(at)) AS first_at
		FROM grouped
		GROUP BY repository_id, incident, if(incident = '', fix_repository_id, 0) AS fix_repository_key,
			if(incident = '', fix, 0) AS fix_key, if(incident = '', culprit, 0) AS culprit_key
	),
	culprits AS (
		SELECT *, arrayMap(x -> tupleElement(x, 3), arrayFilter(x -> tupleElement(x, 2) = chosen
			AND (correction_at = 0 OR tupleElement(tupleElement(x, 1), 1) = correction_at), records)) AS held,
			tupleElement(owner, 1) AS owner_repository_id, tupleElement(tupleElement(owner, 3), 1) AS replaces_id
		FROM folded
	)
SELECT
	names[f.repository_id] AS repository, f.repository_id AS repository_id, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at, u.merged_at)
		AS culprit_merged,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2), u.tier) AS culprit_tier,
	-- The read size is the later one only while the read merge is one the local row has yet to record.
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3),
		if(u.merged_at IS NOT NULL AND c.merged_at IS NULL, coalesce(u.size, c.size), coalesce(c.size, u.size)))
		AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	names[f.owner_repository_id] AS fix_repository, f.owner_repository_id AS fix_repository_id,
	tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	if(f.replaces_id = 0, NULL, names[f.replaces_id]) AS replaces_repository, f.replaces_id AS replaces_repository_id,
	tupleElement(tupleElement(f.owner, 3), 2) AS replaces, f.first_at AS at
FROM culprits AS f
LEFT JOIN pulls AS c FINAL ON c.repository_id = f.repository_id AND c.number = f.chosen
LEFT JOIN (SELECT * FROM culprit_pulls FINAL WHERE NOT missing) AS u
	ON u.repository_id = f.repository_id AND u.number = f.chosen;

CREATE OR REPLACE VIEW v_landed AS
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
	p.quest AS quest, p.head_sha AS head_sha, q.candidate AS tested_head, p.body AS body,
	assumeNotNull(p.merged_at) AS landed_at
FROM v_pulls AS p LEFT JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number,
		toNullable(argMax(candidate, at)) AS candidate
	FROM queue_landings FINAL
	GROUP BY repository_id, unresolved, base, number
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number)
	= (q.repository_id, q.unresolved, q.base, q.number)
WHERE p.state = 'merged' AND p.merged_at IS NOT NULL
UNION ALL
-- A push during settlement can leave the PR open to land again. Prefer exact evidence over a nearby observation.
WITH (p.head_sha = q.candidate OR ifNull(p.head_sha = q.commit, 0)) AS exact_match
SELECT p.repository, p.repository_id, p.number, p.title, p.quest, p.head_sha, toNullable(q.candidate), p.body,
	q.at AS landed_at
FROM v_pulls AS p INNER JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number, candidate, commit, at
	FROM queue_landings FINAL
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number)
	= (q.repository_id, q.unresolved, q.base, q.number)
WHERE p.state = 'closed' AND (
	exact_match
	-- Retire this window once landings from older senders age out.
	OR (q.commit IS NULL AND p.closed_at IS NOT NULL AND abs(dateDiff('second', assumeNotNull(p.closed_at), q.at)) <= 120)
)
ORDER BY exact_match DESC, q.at DESC, q.candidate DESC
LIMIT 1 BY p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number
COMMENT 'Landed PRs, their GitHub merge or trusted queue landing time, and the head the queue tested (`tested_head`, NULL when no queue landing is recorded)';

CREATE OR REPLACE VIEW v_open_prs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.auto_merge AS auto_merge,
	if(q.head_sha = p.head_sha AND q.base = p.base, q.merge_queue, if(isNull(q.merge_queue), NULL, false)) AS merge_queue,
	p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.wait_items AS wait_items, p.maintainer_waiting AS maintainer_waiting, p.afk_unsure AS afk_unsure,
	p.waits AS waits, p.waiting AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	if(position(p.repository, ' ') = 0, concat('https://github.com/', p.repository, '/pull/', toString(p.number)), NULL) AS url
FROM v_pulls AS p
LEFT JOIN pull_merge_queue AS q FINAL ON q.repository_id = p.repository_id AND q.number = p.number
LEFT JOIN (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax(outcome, ingested_at) AS outcome, argMax(tier, ingested_at) AS tier, argMax(level, ingested_at) AS level
	FROM review_runs FINAL
	GROUP BY id, unresolved, number, head
) AS r ON r.id = p.repository_id AND r.unresolved = if(p.repository_id = 0, p.repository, '')
	AND r.number = p.number AND r.head = p.head_sha
WHERE p.state = 'open'
	AND p.repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	AND (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number, p.head_sha) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate FROM queue_landings FINAL
	)
COMMENT 'Open PRs of unarchived repositories: age, quest, waits, and review status at the current head';

CREATE OR REPLACE VIEW v_pr_benchmark AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
session_shares AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository, arrayJoin(pulls) AS number, length(pulls) AS share,
		input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, timing, idle_ms
	FROM sessions FINAL WHERE notEmpty(pulls)
), measured AS (
	SELECT id, unresolved, number, count() AS sessions, any(repository) AS seen,
		sum(input_tokens / share) AS input_tokens, sum(cache_read_tokens / share) AS cache_read_tokens,
		sum(cache_write_tokens / share) AS cache_write_tokens, sum(output_tokens / share) AS output_tokens,
		sumOrNull(timing.active_ms / share) AS active_ms, sumOrNull(timing.wait_ms / share) AS wait_ms,
		sumOrNull(idle_ms / share) AS idle_ms, sum(timing.unknown_ms / share) AS unknown_ms, sumOrNull(timing.cpu_ms / share) AS observed_cpu_ms,
		countIf(isNull(timing.active_ms)) AS sessions_without_turns, countIf(isNull(timing.wait_ms)) AS sessions_without_waits,
		sumMap(mapApply((kind, ms) -> (kind, ms / share), timing.waits_by_kind_ms)) AS waits_by_kind_ms
	FROM session_shares GROUP BY id, unresolved, number
), risk AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax((tier, risk_reason, outcome), (ingested_at, run)) AS review
	FROM review_runs FINAL GROUP BY id, unresolved, number, head
), prs AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, repository, number, title, state,
		head_sha
	FROM v_pulls
), keys AS (
	SELECT DISTINCT id, unresolved, number FROM (
		SELECT id, unresolved, number FROM measured UNION ALL SELECT id, unresolved, number FROM prs
	)
)
-- An ID no evidence names, as a session's sender may carry, shows under the name its PR row or sessions gave, marked
-- with its ID while another holds that name.
SELECT multiIf(k.id = 0, k.unresolved, mapContains(names, k.id), names[k.id], p.repository != '', p.repository,
		holders[m.seen] IN (0, k.id), m.seen, concat(m.seen, ' (id ', toString(k.id), ')')) AS repository,
	k.number AS number, nullIf(p.title, '') AS title,
	nullIf(p.state, '') AS state,
	nullIf(r.review.1, '') AS risk_tier, nullIf(r.review.2, '') AS risk_reason, nullIf(r.review.3, '') AS review_outcome,
	m.sessions AS sessions, m.input_tokens AS input_tokens, m.cache_read_tokens AS cache_read_tokens,
	m.cache_write_tokens AS cache_write_tokens, m.output_tokens AS output_tokens, m.active_ms AS active_ms,
	m.wait_ms AS wait_ms, m.idle_ms AS idle_ms, if(m.sessions > 0, m.unknown_ms, NULL) AS unknown_ms, m.observed_cpu_ms AS observed_cpu_ms,
	m.sessions_without_turns AS sessions_without_turns, m.sessions_without_waits AS sessions_without_waits,
	m.waits_by_kind_ms AS waits_by_kind_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(k.number)), NULL) AS pr_url
FROM keys AS k
LEFT JOIN prs AS p ON (k.id, k.unresolved, k.number) = (p.id, p.unresolved, p.number)
LEFT JOIN measured AS m ON (k.id, k.unresolved, k.number) = (m.id, m.unresolved, m.number)
LEFT JOIN risk AS r ON (k.id, k.unresolved, k.number, p.head_sha) = (r.id, r.unresolved, r.number, r.head)
COMMENT 'Lifetime per-PR tokens, observed CPU, measured, idle, and unknown time, and current-head review risk, once per repository ID';

CREATE OR REPLACE VIEW v_quests AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
latest AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, argMax(commit, pushed_at) AS commit,
		max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository_id, unresolved
)
SELECT
	multiIf(q.repository_id = 0, q.repository, mapContains(names, q.repository_id), names[q.repository_id],
			holders[q.repository] IN (0, q.repository_id), q.repository, concat(q.repository, ' (id ', toString(q.repository_id), ')')) AS repository,
	q.repository_id AS repository_id, q.path AS path, q.milestone AS milestone, q.title AS title, q.size AS size,
	q.kind AS kind, multiIf(q.scheduled_until > today(), 'scheduled',
		q.state_after_schedule = 'blocked', 'blocked', c.quest != '', 'claimed', q.state_after_schedule) AS state,
	q.requires AS requires, q.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', q.wait_items) AS maintainer_waiting,
	if(empty(q.wait_items), q.waits, arrayMap(w -> tupleElement(w, 'text'), q.wait_items)) AS waits,
	length(waits) AS waiting,
	state = 'claimed' AS claimed,
	if(claimed, c.claim_url, NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', q.commit, '/', q.path), NULL) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository_id = l.repository_id AND if(q.repository_id = 0, q.repository, '') = l.unresolved
	AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository_id = q.repository_id
	AND c.unresolved = if(q.repository_id = 0, q.repository, '') AND c.quest = q.path
WHERE q.repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
COMMENT 'Current quests per unarchived repository (latest main snapshot), by repository ID under its current name';

-- Each priced session with its size for spend: its coordinator-routed size where `quest records route` recorded one
-- (a reviewer's is its review level), else its quest's size in the latest default-branch tree at or before the session
-- started (so a later resize or deletion never rewrites it), else its only PR's `## Models` size. The quest is the
-- session's own, else its only PR's. sessions.size stays routed-only, so routing and experiment denominators
-- (v_model_cells, ui_writer_pulls) never count these inferred sizes.
CREATE OR REPLACE VIEW v_sized_sessions AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT s.* EXCEPT (size, number, unresolved), s.size AS routed_size,
	multiIf(s.size IS NOT NULL, s.size, q.quest_size IS NOT NULL, q.quest_size, p.pull_size) AS size,
	CAST(multiIf(s.size IS NOT NULL, 'routed', q.quest_size IS NOT NULL, 'quest', p.pull_size IS NOT NULL, 'pull', NULL)
		AS Nullable(Enum8('routed' = 1, 'quest' = 2, 'pull' = 3))) AS size_source
FROM (
	SELECT *, if(length(pulls) = 1, pulls[1], 0) AS number,
		if(repository_id != 0, repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions
) AS s
LEFT JOIN (
	SELECT repository_id AS pull_id, if(pull_id = 0, repository, '') AS pull_unresolved, number AS pull_number,
		quest AS pull_quest, size AS pull_size
	FROM v_pulls
) AS p ON p.pull_id = s.id AND p.pull_unresolved = s.unresolved AND p.pull_number = s.number
ASOF LEFT JOIN (
	SELECT repository_id AS tree_id, if(tree_id = 0, repository, '') AS tree_unresolved, commit AS tree_commit,
		pushed_at AS tree_pushed_at
	FROM quest_trees FINAL
) AS t ON t.tree_id = s.id AND t.tree_unresolved = s.unresolved AND s.start >= t.tree_pushed_at
LEFT JOIN (
	SELECT repository_id AS quest_id, if(quest_id = 0, repository, '') AS quest_unresolved, commit AS quest_commit,
		pushed_at AS quest_pushed_at, path AS quest_path, size AS quest_size
	FROM quest_snapshots FINAL
	WHERE kind = 'quest'
) AS q ON q.quest_id = s.id AND q.quest_unresolved = s.unresolved AND q.quest_commit = t.tree_commit
	AND q.quest_pushed_at = t.tree_pushed_at AND q.quest_path = coalesce(s.quest, p.pull_quest, '')
COMMENT 'Priced sessions with size resolved for spend: routed, else its quest''s size in the tree when it started, else its only PR''s size (size_source says which; routed_size keeps sessions.size; NULL when unknown or ambiguous)';

CREATE OR REPLACE VIEW ui_open_prs AS
SELECT repository, number, title, quest, opened_at, updated_at, waiting, review_outcome, url AS pr_url
FROM v_open_prs
COMMENT 'Dashboard: current open PRs';

CREATE OR REPLACE VIEW ui_pr_benchmark AS
SELECT * FROM v_pr_benchmark
COMMENT 'Dashboard: lifetime per-PR tokens, timing, CPU, and risk';

-- Each landed PR once per host that uploaded a session on it, `(no sessions)` for one no session names, so a host's
-- share of measured landed PRs and the PRs with no spend on record read apart. `complete` is false where any of the
-- host's sessions on it priced only a lower bound.
CREATE OR REPLACE VIEW ui_pr_coverage AS
WITH sessions AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number,
		if(host = 'r2-backfill', '(unknown)', host) AS host, count() AS sessions, min(cost_complete) AS complete
	FROM v_session_pulls GROUP BY repository_id, unresolved, number, host
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.number AS number, l.landed_at AS landed_at,
	if(s.host = '', '(no sessions)', s.host) AS host, s.sessions AS sessions, if(s.host = '', false, s.complete)::Bool AS complete
FROM (SELECT repository, repository_id, if(repository_id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY repository, repository_id, unresolved, number) AS l
LEFT JOIN sessions AS s ON (s.repository_id, s.unresolved, s.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Dashboard: each landed PR per host that uploaded a session on it, or `(no sessions)`, with whether that host''s spend on it is complete';

-- Each PR's lifecycle from its claim to its merge. The sequential stages run between observed instants: the earliest
-- implementing session's start (claim), the PR's opening, its reviewer seats' first start and last end (else, for the
-- start alone, its first GitHub review), the start of the merge queue attempt that landed it (its first entry at or
-- after its last drop, which a requeue can share), and its landing as v_landed trusts it. Each stage is null when
-- either instant is unobserved and zero when they arrive out of order. Overlapping measured waits sit beside them:
-- iterating sessions' time (less sub-agents', which run within their iterating parent's), answer waits of decisions
-- answered by the landing, and agents' person and merge-queue waits from sessions that measured their waits (a sender
-- that could not read them sends none, and a row stored before timing existed has none).
-- review_runs.ingested_at is no review time: the R2 backfill shifts it back a century and a resend overwrites it.
CREATE OR REPLACE VIEW ui_pr_lifecycle AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(a, b) -> toUInt64(if(dateDiff('millisecond', a, b) < 0, 0, dateDiff('millisecond', a, b))) AS span,
reviewed AS (
	SELECT harness, session, groupUniqArray((id, unresolved, number)) AS keys
	FROM v_review_rounds GROUP BY harness, session
),
-- Each session once, under each PR it worked on and each PR its rounds reviewed, `reviewing` marking the latter.
worked AS (
	SELECT id, unresolved, number,
		minOrNullIf(start, NOT reviewing AND role = 'implementing') AS claimed_at,
		sumOrNullIf(duration_ms, NOT reviewing AND role = 'iterating' AND NOT nested) AS iterate_ms,
		sumOrNullIf(person, NOT reviewing AND measured) AS person_wait_ms,
		sumOrNullIf(queue, NOT reviewing AND measured) AS queue_wait_ms,
		minOrNullIf(start, reviewing) AS review_started_at, maxOrNullIf(greatest(start, end), reviewing) AS review_ended_at,
		-- Union wall time across parallel seats, but count both seats in the compute total.
		toUInt64(intervalLengthSumOrNullIf(toUnixTimestamp64Milli(start), toUnixTimestamp64Milli(greatest(start, end)), reviewing)) AS review_active_ms,
		sumOrNullIf(duration_ms, reviewing) AS review_session_ms
	FROM (
		SELECT tupleElement(key, 1) AS reviewing, tupleElement(key, 2) AS id, tupleElement(key, 3) AS unresolved,
			tupleElement(key, 4) AS number, start, end, duration_ms, role,
			tupleElement(timing, 'wait_ms') IS NOT NULL AS measured,
			tupleElement(timing, 'waits_by_kind_ms')['person'] AS person,
			tupleElement(timing, 'waits_by_kind_ms')['merge-queue'] AS queue,
			-- A sub-agent with no skill of its own inherits its parent's role and PRs, and runs within the parent's time.
			has(groupArrayIf((harness, session), NOT reviewing AND role = 'iterating')
				OVER (PARTITION BY id, unresolved, number), (harness, ifNull(parent, ''))) AS nested
		FROM (
			SELECT s.harness AS harness, s.session AS session, s.parent AS parent, s.start AS start, s.end AS end,
				s.duration_ms AS duration_ms, s.role AS role, s.timing AS timing,
				if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS own,
				arrayConcat(arrayMap(n -> (false, own, if(own = 0, s.repository, ''), n), s.pulls),
					arrayMap(k -> (true, tupleElement(k, 1), tupleElement(k, 2), tupleElement(k, 3)), r.keys)) AS keys
			FROM sessions AS s FINAL
			LEFT JOIN reviewed AS r ON r.harness = s.harness AND r.session = s.session
		) ARRAY JOIN keys AS key
	)
	GROUP BY id, unresolved, number
), events AS (
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, number, toNullable(min(at)) AS reviewed_at
	FROM pull_events FINAL WHERE event = 'pull_request_review'
	GROUP BY id, unresolved, number
), decided AS (
	-- `at` is when the person answered, `answer_ms` how long they took. Questions batched into one dialog share its
	-- wall-clock wait, so each dialog counts once at its latest answer and longest wait; a question with no dialog
	-- counts alone. An answer implies a surfaced decision, so the ordinal alone tells a session's dialogless ones apart.
	SELECT tupleElement(arrayLast(x -> tupleElement(x, 1) <= answered_at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, number, groupArray((answered_at, wait_ms)) AS answers
	FROM (
		SELECT repository, assumeNotNull(number) AS number, max(at) AS answered_at,
			max(assumeNotNull(answer_ms)) AS wait_ms
		FROM decisions FINAL WHERE number IS NOT NULL AND answer_ms IS NOT NULL
		GROUP BY repository, number, harness, session, dialog_id, if(dialog_id IS NULL, ordinal, 0)
	)
	GROUP BY id, unresolved, number
), queued AS (
	SELECT id, unresolved, number,
		minOrNullIf(at, state IN ('queued', 'testing') AND ifNull(at >= dropped_at, true)) AS queued_at
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, state, at,
			maxOrNullIf(at, state = 'dropped') OVER (PARTITION BY id, unresolved, number) AS dropped_at
		FROM queue_events FINAL
	)
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
)
SELECT repository, repository_id, number, title, state, claimed_at, opened_at, review_started_at, review_ended_at, queued_at,
	merged_at,
	span(claimed_at, opened_at) AS claim_ms,
	span(opened_at, review_started_at) AS implement_ms,
	span(review_started_at, review_ended_at) AS review_ms,
	review_active_ms, review_session_ms, if(review_ms IS NULL, NULL, toUInt64(greatest(0, review_ms - review_active_ms))) AS review_gap_ms,
	span(coalesce(review_ended_at, review_started_at), coalesce(queued_at, merged_at)) AS post_review_ms,
	span(queued_at, merged_at) AS queue_ms,
	span(least(coalesce(claimed_at, opened_at), opened_at), merged_at) AS total_ms,
	iterate_ms,
	if(empty(answered), NULL, arraySum(a -> tupleElement(a, 2), answered)) AS decision_wait_ms,
	person_wait_ms, queue_wait_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
		p.state AS state, w.claimed_at AS claimed_at, toNullable(p.opened_at) AS opened_at,
		coalesce(w.review_started_at, e.reviewed_at) AS review_started_at, w.review_ended_at AS review_ended_at,
		w.review_active_ms AS review_active_ms, w.review_session_ms AS review_session_ms,
		q.queued_at AS queued_at, l.landed_at AS merged_at,
		w.iterate_ms AS iterate_ms, w.person_wait_ms AS person_wait_ms, w.queue_wait_ms AS queue_wait_ms,
		arrayFilter(a -> l.landed_at IS NULL OR tupleElement(a, 1) <= assumeNotNull(l.landed_at), d.answers) AS answered
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN worked AS w ON w.id = p.repository_id AND w.unresolved = p.unresolved AND w.number = p.number
	LEFT JOIN events AS e ON e.id = p.repository_id AND e.unresolved = p.unresolved AND e.number = p.number
	LEFT JOIN decided AS d ON d.id = p.repository_id AND d.unresolved = p.unresolved AND d.number = p.number
	LEFT JOIN queued AS q ON q.id = p.repository_id AND q.unresolved = p.unresolved AND q.number = p.number
	LEFT JOIN landed AS l ON l.id = p.repository_id AND l.unresolved = p.unresolved AND l.number = p.number
)
COMMENT 'Dashboard: each PR''s lifecycle instants, sequential stage durations (null when unobserved), and overlapping waits';

CREATE OR REPLACE VIEW ui_quests AS
WITH p -> arrayStringConcat(arrayMap(segment -> encodeURLComponent(segment), splitByChar('/', p)), '/') AS encode_path
SELECT repository, milestone, path, kind, title, state, size, length(waits) AS waits, claimed,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', commit, '/', encode_path(path)), NULL)
		AS quest_url,
	if(startsWith(q.claim_url, 'quest/'), if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/tree/',
		encode_path(assumeNotNull(q.claim_url))), NULL), q.claim_url) AS claim_url
FROM v_quests AS q
COMMENT 'Dashboard: current quests and epics';

-- 0056's ui_spend split by each session's v_sized_sessions size.
CREATE OR REPLACE VIEW ui_spend AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
	(SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT days, toDate(start) AS day, repository, role, size, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS sub_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		attributed AND mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS attributed_sub_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count,
	sumMapIf(mapFromArrays(reasons, arrayMap(x -> toUInt64(1), reasons)), i = 1 AND NOT exact) AS incomplete_reasons,
	countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start,
		multiIf(mapContains(names, id), names[id], holders[repository] = 0, repository,
			concat(repository, ' (id ', toString(id), ')')) AS repository,
		role, size, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		if(empty(unpriced_codes), ['unspecified'], unpriced_codes) AS reasons,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM v_sized_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, size, harness, model, effort, host
COMMENT 'Dashboard: session API list-price and $200 subscription-effective spend per window, day, repository, role, size (v_sized_sessions), harness, model, effort, and host';

CREATE OR REPLACE VIEW v_breakages AS
SELECT * FROM v_folded_breakages(corrected = true)
COMMENT 'Escaped bugs folded from admitted breakage reports and maintainer decisions, by repository ID';

-- ClickHouse plans a view again at each reference but a scalar subquery once per query, however deeply views nest it.
-- Folding breakages is the costliest of them to plan, so views needing only their keys read v_breakage_links.
CREATE OR REPLACE VIEW v_breakage_lookup AS
SELECT groupArray((repository_id, culprit, fix_repository_id, fix, at)) AS links FROM v_breakages
COMMENT 'One row: the culprit, fix and time of every escaped bug in v_breakages';

CREATE OR REPLACE VIEW v_breakage_links AS
SELECT tupleElement(link, 1) AS repository_id, tupleElement(link, 2) AS culprit, tupleElement(link, 3) AS fix_repository_id,
	tupleElement(link, 4) AS fix, tupleElement(link, 5) AS at
FROM (SELECT arrayJoin((SELECT links FROM v_breakage_lookup)) AS link)
COMMENT 'The culprit, fix and time of each escaped bug in v_breakages, folded once per query however many views read it';

CREATE OR REPLACE VIEW v_milestones AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
past AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE pushed_at <= now64(3) - INTERVAL 7 DAY
		AND repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	GROUP BY repository_id, unresolved
),
before AS (
	SELECT p.repository_id AS repository_id, p.unresolved AS unresolved,
		multiIf(repository_id = 0, any(p.seen), mapContains(names, repository_id), names[repository_id],
			holders[any(p.seen)] IN (0, repository_id), any(p.seen), concat(any(p.seen), ' (id ', toString(repository_id), ')')) AS shown,
		q.milestone AS milestone, count() AS quests
	FROM quest_snapshots AS q FINAL
	INNER JOIN past AS p ON q.repository_id = p.repository_id AND if(q.repository_id = 0, q.repository, '') = p.unresolved
		AND q.commit = p.commit AND q.pushed_at = p.at
	WHERE q.kind = 'quest'
	GROUP BY repository_id, unresolved, milestone
),
now AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, milestone,
		count() AS quests,
		countIf(state = 'ready') AS ready, countIf(state = 'claimed') AS claimed, countIf(state = 'waiting') AS waiting,
		countIf(state = 'blocked') AS blocked, countIf(state = 'scheduled') AS scheduled,
		countIf(size = 'XS') AS xs, countIf(size = 'S') AS s, countIf(size = 'M') AS m, countIf(size = 'L') AS l,
		countIf(size = 'XL') AS xl
	FROM v_quests
	WHERE kind = 'quest'
	GROUP BY repository_id, unresolved, milestone
),
-- Milestones then or now, so one emptied within the 7 days reads as 0 quests with its burn.
keys AS (
	SELECT repository_id, unresolved, milestone, any(shown) AS shown
	FROM (
		SELECT repository_id, unresolved, milestone, shown FROM now
		UNION ALL SELECT repository_id, unresolved, milestone, shown FROM before
	)
	GROUP BY repository_id, unresolved, milestone
)
SELECT k.shown AS repository, k.milestone AS milestone, n.quests AS quests, n.ready AS ready,
	n.claimed AS claimed, n.waiting AS waiting, n.blocked AS blocked, n.scheduled AS scheduled,
	n.xs AS xs, n.s AS s, n.m AS m, n.l AS l, n.xl AS xl,
	if(b.milestone = '', NULL, b.quests) AS quests_7d_ago,
	if(b.milestone = '', NULL, toInt64(b.quests) - toInt64(n.quests)) AS burned_7d
FROM keys AS k
LEFT JOIN now AS n ON n.repository_id = k.repository_id AND n.unresolved = k.unresolved AND n.milestone = k.milestone
LEFT JOIN before AS b ON b.repository_id = k.repository_id AND b.unresolved = k.unresolved AND b.milestone = k.milestone
COMMENT 'Current quest counts per milestone of unarchived repositories by state and size, with net 7-day burn';

-- Each landed PR's review coverage: the head its passing or accepted review names, preferring the tested head.
CREATE OR REPLACE VIEW v_pr_review_coverage AS
WITH heads AS (
	SELECT id, unresolved, number, head, argMax(tier, ingested_at) AS tier
	FROM v_review_runs
	WHERE outcome IN ('passed', 'passed with no local reviewer', 'findings accepted')
	GROUP BY id, unresolved, number, head
), reviews AS (
	SELECT id, unresolved, number, mapFromArrays(groupArray(head), groupArray(toString(tier))) AS tiers
	FROM heads GROUP BY id, unresolved, number
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.unresolved AS unresolved, l.number AS number,
	l.title AS title, l.quest AS quest, l.head_sha AS head_sha, l.tested_head AS tested_head, l.landed_at AS landed_at,
	CAST(multiIf(
		l.tested_head IS NOT NULL AND mapContains(r.tiers, assumeNotNull(l.tested_head)), 'tested',
		mapContains(r.tiers, l.head_sha), 'head',
		notEmpty(r.tiers), 'earlier',
		'none'
	), 'Enum8(\'tested\' = 1, \'head\' = 2, \'earlier\' = 3, \'none\' = 4)') AS matched,
	multiIf(matched = 'tested', l.tested_head, matched = 'head', toNullable(l.head_sha), NULL) AS reviewed_head,
	if(isNull(reviewed_head), NULL, nullIf(r.tiers[assumeNotNull(reviewed_head)], '')) AS tier
FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_landed) AS l
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Each landed PR once per landing with the head its passing or accepted review names: `tested` (the queue-tested head), `head` (GitHub''s head), `earlier` (only other heads passed), or `none`; `reviewed_head` and its run''s `tier` are NULL unless tested or head matched, and `tier` is NULL for an unclassified run';

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Admitted breakage reports folded by repository ID before maintainer decisions';

-- One row per ended PR and model, including a missing model for unexplained spend or absent telemetry.
CREATE OR REPLACE VIEW v_wasted_spend AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
ended AS (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.unresolved AS unresolved, p.number AS number,
		l.landed_at IS NOT NULL AS landed, coalesce(l.landed_at, p.closed_at, p.updated_at) AS ended_at
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, minOrNull(landed_at) AS landed_at
		FROM v_landed GROUP BY repository_id, unresolved, number
	) AS l USING (repository_id, unresolved, number)
	WHERE p.state = 'closed' OR l.landed_at IS NOT NULL
), parts AS (
	-- As in ui_spend, cap the parts at the session total and preserve any residual. Divide before exploding pulls.
	WITH arraySum(m -> m.cost, models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= named_at, aliases[repository]).2) AS id,
		if(id = 0, repository, '') AS unresolved, pulls, length(pulls) AS divisor,
		arrayConcat(arrayMap(m -> (m.model, m.cost * scale, m.complete), models),
			[(NULL, greatest(0, cost - recorded), complete OR NOT arrayAll(m -> m.complete, models))]) AS pieces
	FROM v_priced_sessions WHERE notEmpty(pulls)
), spend AS (
	SELECT id, unresolved, number, part.1 AS model, sum(part.2 / divisor) AS usd, min(part.3) AS priced
	FROM parts ARRAY JOIN pieces AS part, arrayEnumerate(pieces) AS i ARRAY JOIN pulls AS number
	WHERE i < length(pieces) OR i = 1 OR part.2 > 1e-9 OR NOT part.3
	GROUP BY id, unresolved, number, model
)
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number,
	p.ended_at AS ended_at, toMonday(p.ended_at) AS week, p.landed AS landed, s.model AS model,
	s.usd AS spend_usd, toBool(s.priced) AS spend_usd_complete,
	s.usd / nullIf(multipliers[ifNull(s.model, '')], 0) AS sub_spend_usd,
	toBool(s.priced AND sub_spend_usd IS NOT NULL) AS sub_spend_usd_complete
FROM ended AS p LEFT JOIN spend AS s ON p.repository_id = s.id AND p.unresolved = s.unresolved AND p.number = s.number
COMMENT 'Lifetime recorded spend per ended PR and model by outcome week. Count distinct PRs across models. Missing sessions are incomplete';

-- 0023's culprit rates, with a landed head's tier from v_pr_review_coverage so a queue-moved branch keeps its tier.
CREATE OR REPLACE VIEW ui_culprits AS
WITH writers AS (
	SELECT DISTINCT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
)
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT c.repository AS repository, c.landed_at AS at, nullIf(w.model, '') AS model, c.tier AS risk_tier,
		(c.repository_id, c.number) IN (SELECT repository_id, culprit FROM v_breakage_links WHERE at <= now64(3)) AS culprit
	FROM v_pr_review_coverage AS c
	LEFT JOIN writers AS w ON w.repository_id = c.repository_id AND w.unresolved = c.unresolved AND w.number = c.number
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and passing review tier';

CREATE OR REPLACE VIEW ui_merges AS
SELECT days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository_id, number) IN (SELECT fix_repository_id, fix FROM v_breakage_links WHERE fix != 0 AND at <= now64(3)) AS fixes,
		match(body, '(?m)^(?i:Reverts) [^[:space:]]+#[0-9]+[[:blank:]]*\\r?$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, repository
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';

CREATE OR REPLACE VIEW ui_milestones AS
SELECT repository, milestone, quests AS open_quests, ready, claimed, blocked, waiting, quests_7d_ago, burned_7d,
	100 * burned_7d / nullIf(quests_7d_ago, 0) AS progress_pct
FROM v_milestones
COMMENT 'Dashboard: current quests per milestone by state, with 7-day net progress';

-- Lifetime counts per repository and Quest build (`rules_version`), each attributed to the build its own rows recorded:
-- a landed PR to its latest writing (implementing or iterating) session's, review rounds and settled finding outcomes to
-- their run's, and spend to each session's. A blank or missing build, as older posts carry, reads as `unknown`. Counts
-- add across repositories, so a reader derives rates from their sums. As in v_model_cells, a PR escaped within 7 days
-- when a breakage was found within 7 days of a landing at least 7 days old.
CREATE OR REPLACE VIEW ui_rules_deltas AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	v -> coalesce(nullIf(v, ''), 'unknown') AS build,
spend AS (
	SELECT id, unresolved, any(posted) AS seen, version, uniqExact(number) AS spent_prs, sum(cost) AS spend,
		uniqExactIf((harness, session), NOT cost_complete) AS incomplete_sessions, min(start) AS first_seen
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, repository AS posted, number, build(rules_version) AS version, start,
			cost / length(pulls) AS cost, cost_complete, harness, session
		FROM v_priced_sessions ARRAY JOIN pulls AS number
	)
	GROUP BY id, unresolved, version
),
-- The sessions table itself, not v_priced_sessions again: its build and start are all a landing's attribution needs.
writers AS (
	SELECT id, unresolved, number, argMax(build(rules_version), start) AS version
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, rules_version, start
		FROM sessions FINAL ARRAY JOIN pulls AS number
		WHERE role IN ('implementing', 'iterating')
	)
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, number,
		min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	SELECT repository_id AS id, culprit AS number, groupArray(at) AS found
	FROM v_breakage_links WHERE culprit != 0
	GROUP BY id, number
), merges AS (
	SELECT l.id AS id, l.unresolved AS unresolved, any(l.shown) AS seen, build(w.version) AS version, count() AS merged,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY
			AND arrayExists(t -> t BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY, b.found)) AS escapes
	FROM landed AS l
	LEFT JOIN writers AS w ON w.id = l.id AND w.unresolved = l.unresolved AND w.number = l.number
	LEFT JOIN bugs AS b ON b.id = l.id AND b.number = l.number
	WHERE l.landed_at <= now64(3)
	GROUP BY id, unresolved, version
), runs AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository AS posted, number, head, run, build(rules_version) AS version
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
),
-- Each settled finding's latest outcome, by the repository ID its post carried, else the one its name resolved to when
-- it was read, so an outcome posted under a name the repository has since changed still meets its round.
outcomes AS (
	SELECT id, unresolved, number, harness, session, round, countIf(outcome NOT IN ('', 'superseded')) AS settled,
		countIf(outcome = 'refuted') AS refuted
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, harness, session, round, finding,
			argMax(outcome, ingested_at) AS outcome
		FROM finding_outcomes FINAL
		GROUP BY id, unresolved, number, harness, session, round, finding
	)
	GROUP BY id, unresolved, number, harness, session, round
), reviews AS (
	SELECT r.id AS id, r.unresolved AS unresolved, any(r.posted) AS seen, r.version AS version,
		uniqExact(r.number) AS reviewed_prs, countIf(rr.seat NOT IN ('', 'shadow')) AS rounds, sum(o.settled) AS settled,
		sum(o.refuted) AS refuted
	FROM runs AS r
	LEFT JOIN v_review_rounds AS rr ON rr.id = r.id AND rr.unresolved = r.unresolved AND rr.number = r.number
		AND rr.head = r.head AND rr.run = r.run
	LEFT JOIN outcomes AS o ON o.id = rr.id AND o.unresolved = rr.unresolved AND o.number = rr.number
		AND o.harness = rr.harness AND o.session = rr.session AND o.round = rr.round
	GROUP BY id, unresolved, version
)
SELECT multiIf(id = 0, unresolved, mapContains(names, id), names[id],
		holders[any(seen)] IN (0, id), any(seen), concat(any(seen), ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, version AS rules_version, minOrNull(first) AS first_seen, sum(merged_prs) AS merged_prs,
	sum(mature_prs) AS mature_prs, sum(escaped_prs) AS escaped_prs, sum(reviewed) AS reviewed_prs, sum(review_rounds) AS rounds,
	sum(settled_findings) AS settled, sum(refuted_findings) AS refuted, sum(prs) AS spent_prs, sum(cost) AS spend_usd,
	sum(incomplete) AS incomplete_sessions
FROM (
	SELECT id, unresolved, seen, version, toNullable(first_seen) AS first, 0 AS merged_prs, 0 AS mature_prs,
		0 AS escaped_prs, 0 AS reviewed, 0 AS review_rounds, 0 AS settled_findings, 0 AS refuted_findings,
		spent_prs AS prs, spend AS cost, incomplete_sessions AS incomplete
	FROM spend
	UNION ALL SELECT id, unresolved, seen, version, NULL, merged, mature, escapes, 0, 0, 0, 0, 0, 0, 0 FROM merges
	UNION ALL SELECT id, unresolved, seen, version, NULL, 0, 0, 0, reviewed_prs, rounds, settled, refuted, 0, 0, 0 FROM reviews
)
GROUP BY id, unresolved, version
COMMENT 'Dashboard: lifetime landed, 7-day mature and escaped, reviewed, review round, settled and refuted finding, and spent PR counts and spend per repository and Quest build (rules_version)';

-- Recreate 0028's view using the CLI's closure decision. A reversible dismissal can be advisory,
-- and JSONExtractBool returns false when the ruling omits closed.
CREATE OR REPLACE VIEW ui_tiebreaker_escapes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
runs AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
), dismissed AS (
	SELECT id, unresolved, repository AS posted, number, toString(head) AS head, run,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		JSONExtractString(d, 'path') AS path, JSONExtractString(d, 'title') AS title,
		JSONExtractString(d, 'peer', 'model') AS peer_model, JSONExtractString(d, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(d, 'ruling', 'reason') AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') = 'dismiss'
		AND JSONExtractBool(d, 'ruling', 'closed')
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	-- Nullable fields, so a dismissal whose PR has no escape keeps one row of nulls.
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, culprit AS number,
		groupArray((toNullable(at), toNullable(found), toNullable(reviewer), toNullable(fix_repository), nullIf(fix, 0))) AS bugs
	FROM v_breakages WHERE culprit != 0 AND at <= now64(3)
	GROUP BY id, unresolved, number
)
SELECT multiIf(id = 0, posted, mapContains(names, id), names[id],
		holders[posted] IN (0, id), posted, concat(posted, ' (id ', toString(id), ')')) AS repository,
	number, head, run, round_id, finding, seat, raising_model, peer_model, tiebreaker_model, path, title, reason, landed_at,
	toBool(ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)) AS mature,
	tupleElement(bug, 1) AS found_at,
	toBool(mature AND ifNull(found_at <= landed_at + INTERVAL 7 DAY, false)) AS escaped_7d,
	tupleElement(bug, 2) AS found, tupleElement(bug, 3) AS finder_reviewer,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url,
	if(tupleElement(bug, 5) IS NULL OR position(assumeNotNull(tupleElement(bug, 4)), ' ') != 0, NULL,
		concat('https://github.com/', assumeNotNull(tupleElement(bug, 4)), '/pull/', toString(tupleElement(bug, 5)))) AS fix_url
FROM (
	SELECT x.id AS id, x.posted AS posted, x.number AS number, x.head AS head, x.run AS run, x.round_id AS round_id,
		x.finding AS finding, nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model,
		x.peer_model AS peer_model, x.tiebreaker_model AS tiebreaker_model, x.path AS path, x.title AS title,
		x.reason AS reason, l.landed_at AS landed_at,
		arrayFilter(b -> ifNull(tupleElement(b, 1) >= l.landed_at, true), e.bugs) AS escapes
	FROM dismissed AS x
	LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
		AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
	LEFT JOIN landed AS l ON l.id = x.id AND l.unresolved = x.unresolved AND l.number = x.number
	LEFT JOIN bugs AS e ON e.id = x.id AND e.unresolved = x.unresolved AND e.number = x.number
) LEFT ARRAY JOIN escapes AS bug
COMMENT 'Dashboard: findings closed by tiebreaker dismissal, each joined to the escaped bugs later found in its PR as inspection candidates';

-- Escaped bugs with their culprit's writers and reviewers (as its PR body recorded them and as sessions and review
-- rounds observed them), their finder, and their fix, which may be in another repository, each joined by repository ID.
CREATE OR REPLACE VIEW v_escaped_bugs AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	-- Each writing session's writer is the model it spent most on, else its routing's pick. A helper model it also ran
	-- wrote nothing of its own, nor did an unrouted sub-agent of another session writing the same PR.
	writers AS (
		SELECT id, number, groupUniqArray(CAST((harness, assumeNotNull(tupleElement(writer, 1)), ifNull(tupleElement(writer, 2), 'unknown')), 'Tuple(harness String, model String, effort String)')) AS writers
		FROM (
			SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
				number, harness, model,
				arraySort(m -> (-tupleElement(m, 'cost'), tupleElement(m, 'model'), tupleElement(m, 'effort')),
					arrayFilter(m -> tupleElement(m, 'model') IS NOT NULL, models)) AS ran,
				if(empty(ran), (model, effort), (tupleElement(ran[1], 'model'), tupleElement(ran[1], 'effort'))) AS writer,
				has(groupArray((harness, session)) OVER (PARTITION BY id, number), (harness, ifNull(parent, ''))) AS nested
			FROM v_sessions ARRAY JOIN pulls AS number
			WHERE role IN ('implementing', 'iterating')
		)
		WHERE id != 0 AND tupleElement(writer, 1) IS NOT NULL AND NOT (nested AND model IS NULL)
		GROUP BY id, number
	),
	-- The queue closes some PRs it lands, which GitHub gives no merge time.
	landings AS (
		SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0
	),
	reviewers AS (
		SELECT id, number,
			groupUniqArrayIf(CAST((harness, model, effort), 'Tuple(harness String, model String, effort String)'), seat != 'shadow') AS reviewers
		FROM v_review_rounds
		GROUP BY id, number
	),
	fix_spend AS (
		SELECT repository_id, number, sum(cost) AS cost FROM v_session_pulls WHERE repository_id != 0
		GROUP BY repository_id, number
	)
SELECT
	b.repository AS culprit_repository, b.repository_id AS culprit_repository_id, nullIf(b.culprit, 0) AS culprit,
	nullIf(c.title, '') AS culprit_title, nullIf(c.author, '') AS culprit_author, b.culprit_merged AS culprit_merged,
	b.culprit_tier AS culprit_tier, b.culprit_size AS culprit_size, b.culprit_writers AS recorded_writers,
	b.culprit_reviewers AS recorded_reviewers, w.writers AS session_writers, r.reviewers AS round_reviewers,
	b.fix_repository AS fix_repository, b.fix_repository_id AS fix_repository_id, nullIf(b.fix, 0) AS fix,
	nullIf(b.incident, '') AS incident, b.found AS found, b.reviewer AS finder_reviewer, b.severity AS severity,
	b.replaces_repository AS replaces_repository, b.replaces_repository_id AS replaces_repository_id,
	b.replaces AS replaces, b.at AS found_at,
	dateDiff('second', coalesce(b.culprit_merged, l.landed_at), b.at) / 86400 AS days_to_find,
	if(b.fix = 0, NULL, s.cost) AS fix_cost,
	toBool(b.fix != 0 AND b.fix_repository_id != b.repository_id) AS cross_repository
FROM v_breakages AS b
LEFT JOIN v_pulls AS c ON c.repository_id = b.repository_id AND c.number = b.culprit
LEFT JOIN writers AS w ON w.id = b.repository_id AND w.number = b.culprit
LEFT JOIN reviewers AS r ON r.id = b.repository_id AND r.number = b.culprit
LEFT JOIN landings AS l ON l.repository_id = b.repository_id AND l.number = b.culprit
LEFT JOIN fix_spend AS s ON s.repository_id = b.fix_repository_id AND s.number = b.fix
COMMENT 'Breakages joined to culprit writers/reviewers (recorded and observed), finder, and fix, by repository ID';

CREATE OR REPLACE VIEW v_merge_outcomes AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	events AS (
		SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= at, aliases[repository]).2) AS id,
			if(id = 0, repository, '') AS unresolved, number,
			max(afk_unsure) AS unsure, max(waiting) AS waits
		FROM pull_events FINAL WHERE afk_unsure > 0 OR waiting > 0
		GROUP BY id, unresolved, number
	),
	picks AS (
		SELECT repository_id, number, mapFromArrays(groupArray(head), groupArray(toString(mode))) AS modes
		FROM merge_picks FINAL GROUP BY repository_id, number
	),
	reviews AS (
		SELECT id, unresolved, number,
			countIf(JSONLength(decisions) > 0) > 0 AS flagged,
			countIf(JSONExtractBool(ifNull(checkpoint, '{}'), 'locked')) > 0 AS locked,
			countIf(ifNull(author_access = 'read', false)) > 0 AS non_writer,
			countIf(ifNull(changed_codeowners, false)) > 0 AS codeowners,
			countIf(outcome = 'findings accepted' AND ifNull(accepted_by, 'maintainer') != 'advisor') > 0 AS accepted
		FROM v_review_runs GROUP BY id, unresolved, number
	),
	bugs AS (
		SELECT repository_id, culprit, groupArray(at) AS times
		FROM v_breakage_links GROUP BY repository_id, culprit
	),
	if(l.repository_id = 0, l.repository, '') AS missing_name
SELECT l.repository_id AS repository_id, l.repository AS repository, l.number AS number, l.landed_at AS landed_at,
	coalesce(nullIf(m.modes[ifNull(l.tested_head,l.head_sha)], ''), nullIf(m.modes[l.head_sha], ''), 'unknown') AS mode,
	arrayFilter(x -> notEmpty(x), [
		if(startsWith(p.head_ref, 'quest-plan/'), 'quest-plan', ''),
		if(startsWith(p.head_ref, 'quest-import/'), 'quest-import', ''),
		if(startsWith(p.head_ref, 'release-plz'), 'release-plz', ''),
		if(e.unsure > 0, 'AFK (unsure)', ''), if(e.waits > 0, 'Waiting', ''),
		if(r.flagged, 'decisions', ''), if(r.locked, 'checkpoint', ''),
		if(r.non_writer, 'non-writer', ''),
		if(r.codeowners, 'CODEOWNERS', ''),
		if(r.accepted, '--accept', '')
	]) AS reasons,
	toBool(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature_7d,
	toBool(arrayExists(t -> t BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY, b.times)) AS escaped_7d
FROM v_landed AS l
LEFT JOIN pulls AS p FINAL ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN picks AS m ON (m.repository_id, m.number) = (l.repository_id, l.number)
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN events AS e ON (e.id, e.unresolved, e.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN bugs AS b ON (b.repository_id, b.culprit) = (l.repository_id, l.number) AND l.repository_id != 0
COMMENT 'Landed PRs with observed merge picks and Ask first signals. Missing telemetry never implies manual selection or eligibility.';

-- Compute model maturity and escapes from one expansion of v_landed.
CREATE OR REPLACE VIEW v_model_cells AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	-- Reviews resolve by the ID their post carried, else by the name as of when it was read.
	rounds AS (
		SELECT id, unresolved, number,
			uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
			sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
		FROM v_review_rounds
		GROUP BY id, unresolved, number
	),
	reviewed AS (
		SELECT DISTINCT if(repository_id != 0, repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number
		FROM review_runs FINAL
	),
	-- One row per mature PR, even when several breakages fall inside its window. Keep unresolved
	-- repositories separate as in worked. Only resolved IDs can have admitted breakages.
	mature AS (
		SELECT l.repository_id AS id, if(id = 0, l.repository, '') AS unresolved, l.number AS number,
			true AS merged, countIf(b.culprit != 0 AND b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped
		FROM v_landed AS l
		LEFT JOIN v_breakage_links AS b ON b.repository_id = l.repository_id AND b.culprit = l.number
		WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
		GROUP BY id, unresolved, number
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost, min(cost_complete) AS cost_complete
		FROM v_priced_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	-- Each PR a cell worked on once across its repository's names.
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository_id, if(repository_id = 0, repository, '') AS unresolved, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			countIf((w.repository_id, w.unresolved, w.number) IN reviewed) AS reviewed_pulls,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.rounds, 0), (w.repository_id, w.unresolved, w.number) IN reviewed)) AS rounds_per_pull,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.first_round_findings, 0), (w.repository_id, w.unresolved, w.number) IN reviewed))
				AS first_round_findings_per_pull,
			countIf(m.merged) AS merged_7d, countIf(m.escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN mature AS m ON m.id = w.repository_id AND m.unresolved = w.unresolved AND m.number = w.number
		LEFT JOIN rounds AS r ON r.id = w.repository_id AND r.unresolved = w.unresolved AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost_complete AS cost_complete, c.cost / c.sessions AS cost_per_session, c.cost_complete AS cost_per_session_complete,
	p.pulls AS pulls, p.reviewed_pulls AS reviewed_pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds and first-round findings per reviewed PR, and 7-day escaped-bug rate from trusted landing by (size, role, model, effort)';

-- ClickHouse inlines a view or CTE at each reference and plans every copy, so planning, not reading, dominated the
-- cost views even on an empty store: v_pr_cost expanded its fix spend, and with it v_breakages, twice, and
-- ui_quest_cost expanded v_pr_cost twice. Each now names v_breakage_links and v_pr_cost once, with the same output.

-- 0017's v_pr_cost, its keys gathered by one GROUP BY over spend and fix spend instead of a DISTINCT key list joined
-- back to both. A key's missing side adds zeros and an empty name, as its LEFT JOIN defaults did.
CREATE OR REPLACE VIEW v_pr_cost AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
spend AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, count() AS sessions,
		any(repository) AS seen, sum(cost) AS spent, countIf(NOT cost_complete) AS incomplete,
		sumIf(cost, role IN ('planning', 'implementing')) AS writing_cost,
		sumIf(cost, role IN ('reviewing', 'classifying')) AS review_cost,
		sumIf(cost, role = 'iterating') AS iterate_cost,
		sumIf(cost, role NOT IN ('planning', 'implementing', 'reviewing', 'classifying', 'iterating')) AS other_cost
	FROM v_session_pulls
	GROUP BY repository_id, unresolved, number
),
-- Distinct culprit-fix pairs: one fix closing several incidents of a culprit counts once.
named AS (
	SELECT repository_id, culprit, fix_repository_id, fix,
		count() OVER (PARTITION BY fix_repository_id, fix) AS culprits
	FROM (SELECT DISTINCT repository_id, culprit, fix_repository_id, fix FROM v_breakage_links WHERE fix != 0 AND culprit != 0)
),
fixes AS (
	SELECT n.repository_id AS repository_id, '' AS unresolved, n.culprit AS number, count() AS fixes,
		sum(s.spent / n.culprits) AS fix_cost,
		-- A fix with no recorded sessions yet has unknown spend, not $0.
		countIf(s.sessions = 0 OR s.incomplete > 0) AS incomplete_fixes
	FROM named AS n
	LEFT JOIN spend AS s ON s.repository_id = n.fix_repository_id AND s.unresolved = '' AND s.number = n.fix
	GROUP BY repository_id, number
),
-- Each key holds at most one spend row and one fix row.
costs AS (
	SELECT repository_id, unresolved, number, sum(sessions) AS sessions, max(seen) AS seen, sum(spent) AS spent,
		sum(incomplete) AS incomplete, sum(writing_cost) AS writing_cost, sum(review_cost) AS review_cost,
		sum(iterate_cost) AS iterate_cost, sum(other_cost) AS other_cost, sum(fixes) AS fixes, sum(fix_cost) AS fix_cost,
		sum(incomplete_fixes) AS incomplete_fixes
	FROM (
		SELECT repository_id, unresolved, number, sessions, seen, spent, incomplete, writing_cost, review_cost,
			iterate_cost, other_cost, toUInt64(0) AS fixes, toFloat64(0) AS fix_cost, toUInt64(0) AS incomplete_fixes
		FROM spend
		UNION ALL
		SELECT repository_id, unresolved, number, 0, '', 0, 0, 0, 0, 0, 0, fixes, fix_cost, incomplete_fixes FROM fixes
	)
	GROUP BY repository_id, unresolved, number
)
SELECT
	-- An ID no evidence names, as a session's sender may carry, shows under the name its sessions gave, marked with its
	-- ID while another holds that name.
	multiIf(c.repository_id = 0, c.unresolved, mapContains(names, c.repository_id), names[c.repository_id],
		holders[c.seen] IN (0, c.repository_id), c.seen, concat(c.seen, ' (id ', toString(c.repository_id), ')'))
		AS repository, c.repository_id AS repository_id, c.number AS number,
	nullIf(p.title, '') AS title, nullIf(p.state, '') AS state, p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	c.sessions AS sessions, c.spent AS cost, c.writing_cost AS writing_cost, c.review_cost AS review_cost,
	c.iterate_cost AS iterate_cost, c.other_cost AS other_cost,
	c.fixes AS fixes, c.fix_cost AS fix_cost, c.spent + c.fix_cost AS total_cost,
	-- A culprit known only through a fix has no recorded spend of its own, so its spend is a lower bound.
	(c.sessions > 0 AND c.incomplete = 0)::Bool AS cost_complete, (c.incomplete_fixes = 0)::Bool AS fix_cost_complete,
	(cost_complete AND fix_cost_complete)::Bool AS total_cost_complete
FROM costs AS c
LEFT JOIN v_pulls AS p ON p.repository_id = c.repository_id AND if(p.repository_id = 0, p.repository, '') = c.unresolved
	AND p.number = c.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost, by repository ID across its names';

-- Reads v_breakages rather than v_escaped_bugs, whose writer, reviewer and fix-spend joins it shows nothing of.
CREATE OR REPLACE VIEW ui_bugs AS
SELECT days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	if(position(culprit_repository, ' ') = 0, concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)), NULL)
		AS culprit_url,
	if(position(fix_repository, ' ') = 0, concat('https://github.com/', fix_repository, '/pull/', toString(fix)), NULL) AS fix_url
FROM (
	SELECT b.repository AS culprit_repository, b.at AS found_at, nullIf(b.incident, '') AS incident,
		nullIf(c.title, '') AS culprit_title, b.found AS found, b.reviewer AS finder_reviewer, b.culprit_tier AS culprit_tier,
		nullIf(b.culprit, 0) AS culprit, b.fix_repository AS fix_repository, nullIf(b.fix, 0) AS fix,
		coalesce(l.landed_at, b.culprit_merged) AS culprit_landed
	FROM v_breakages AS b
	LEFT JOIN v_pulls AS c ON c.repository_id = b.repository_id AND c.number = b.culprit
	LEFT JOIN (SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0) AS l
		ON l.repository_id = b.repository_id AND l.number = b.culprit
) ARRAY JOIN [0, 1, 7, 30] AS days
WHERE found_at <= now64(3) AND (days = 0 OR found_at >= now64(3) - toIntervalDay(days))
	AND (culprit_landed IS NULL OR found_at >= culprit_landed)
COMMENT 'Dashboard: escaped bugs per window (0 is lifetime) and culprit repository';

-- 0023's ui_models with subscription-effective spend alongside API list-price spend.
CREATE OR REPLACE VIEW ui_models AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers
SELECT size, role, model, effort, sessions, cost AS spend_usd,
	if(mapContains(multipliers, ifNull(model, '')), cost / multipliers[ifNull(model, '')], NULL) AS sub_spend_usd,
	cost_complete AS spend_usd_complete, reviewed_pulls, rounds_per_pull,
	first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
FROM v_model_cells
COMMENT 'Dashboard: lifetime API list-price and $200 subscription-effective cost and quality by size, role, model, and effort';

CREATE OR REPLACE VIEW ui_pr_cost AS
SELECT repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd, total_cost AS total_usd,
	cost_complete AS spend_usd_complete, fix_cost_complete AS fix_usd_complete, total_cost_complete AS total_usd_complete,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM v_pr_cost
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per PR';

CREATE OR REPLACE VIEW ui_quest_cost AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders, unmatched AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, assumeNotNull(quest) AS path, any(repository) AS seen,
		sum(cost / greatest(length(pulls), 1)) AS direct, min(cost_complete) AS direct_complete,
		count() OVER (PARTITION BY id, unresolved, number) AS paths
	FROM v_priced_sessions LEFT ARRAY JOIN pulls AS number
	WHERE notEmpty(quest)
	GROUP BY id, unresolved, number, path
	HAVING (id, unresolved, number) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), number FROM v_pulls WHERE notEmpty(quest)
	)
)
SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd,
	min(direct_complete) AS spend_usd_complete, min(followup_complete) AS fix_usd_complete,
	(spend_usd_complete AND fix_usd_complete)::Bool AS total_usd_complete
FROM (
	SELECT
		-- A path marks an unmatched session group; v_pr_cost's own quest marks a matched PR.
		if(empty(u.path), p.repository, multiIf(u.id = 0, u.unresolved, mapContains(names, u.id), names[u.id],
			holders[u.seen] IN (0, u.id), u.seen, concat(u.seen, ' (id ', toString(u.id), ')'))) AS repository,
		if(empty(u.path), assumeNotNull(p.quest), u.path) AS quest,
		if(empty(u.path), p.cost, u.direct) AS direct,
		-- Each unmatched PR's fix charge belongs to its one known quest. With conflicting paths only the PR total is
		-- attributable; each candidate quest keeps its known charges and a lower bound.
		if(empty(u.path), p.fix_cost, if(u.paths = 1, p.fix_cost, 0)) AS followup,
		if(empty(u.path), p.cost_complete, u.direct_complete) AS direct_complete,
		if(empty(u.path), p.fix_cost_complete,
			(p.fixes = 0 OR (p.fix_cost_complete AND (u.paths = 1 OR p.fix_cost = 0)))::Bool) AS followup_complete
	FROM v_pr_cost AS p
	FULL JOIN unmatched AS u
		ON p.repository_id = u.id AND if(p.repository_id = 0, p.repository, '') = u.unresolved AND p.number = u.number
	WHERE notEmpty(u.path) OR notEmpty(p.quest)
)
GROUP BY repository, quest
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';

-- Each reviewer seat's returns on each PR it reviewed, under the model and effort that ran it and the PR's quest size
-- (else the level its session was routed at): its rounds and their cost, as the reviewing session's split over its
-- rounds plus its sub-agents' shares; its findings net of superseded copies carried into later rounds, by outcome as
-- v_finding_outcomes settles them, superseded and unobserved (open) ones apart, each credited to the round that raised
-- it, whichever round kept it open; whether another seat reviewed one of
-- its heads (`shared`); whether it scored a round 0 to 3, the wrong approach; its fixed findings no other seat
-- raised on the same head within 3 lines (`unique_fixed`), counted only on heads another seat reviewed; and the escaped
-- bugs later found naming the PR, which it missed. `sub_cost` prices its cost on a $200 subscription, as ui_reviewers
-- did, which this replaces.
CREATE OR REPLACE VIEW ui_reviewer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
rounds AS (
	SELECT *, count() OVER (PARTITION BY harness, session) AS session_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds
),
findings AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, r.harness AS harness, r.session AS session,
		r.round AS round, tupleElement(f.credited, 3) AS path, tupleElement(f.credited, 4) AS line, f.outcome AS outcome,
		r.head AS head, r.seat AS seat
	FROM (
		-- Each copy follows the links back to its original, whose head its line must be compared on.
		SELECT *, concat(harness, ':', session, ':', toString(round)) AS turn, concat(turn, ':', toString(finding)) AS own,
			mapFromArrays(
				groupArrayIf(concat(assumeNotNull(carried_round), ':', toString(assumeNotNull(carried_finding))), carried_round IS NOT NULL)
					OVER (PARTITION BY id, unresolved, number),
				groupArrayIf(own, carried_round IS NOT NULL) OVER (PARTITION BY id, unresolved, number)
			) AS links,
			arrayFold((at, _) -> if(mapContains(links, at), links[at], at), mapKeys(links), own) AS origin,
			arrayFirst(x -> tupleElement(x, 1) = origin,
				groupArray((own, turn, path, line_start)) OVER (PARTITION BY id, unresolved, number)) AS credited
		FROM v_finding_outcomes
	) AS f
	INNER JOIN (SELECT *, concat(harness, ':', session, ':', toString(round)) AS turn FROM v_review_rounds) AS r
		ON (r.id, r.unresolved, r.number, r.turn) = (f.id, f.unresolved, f.number, tupleElement(f.credited, 2))
	WHERE r.seat != 'shadow'
),
heads AS (
	SELECT id, unresolved, number, head, uniqExact(harness, seat) AS seats
	FROM v_review_rounds WHERE seat != 'shadow' GROUP BY id, unresolved, number, head
),
raised AS (
	SELECT id, unresolved, number, head, groupArray((harness, seat, path, line)) AS raised
	FROM findings GROUP BY id, unresolved, number, head
),
by_round AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, f.harness AS harness, f.session AS session,
		f.round AS round, count() AS raised, countIf(f.outcome = 'fixed') AS fixed, countIf(f.outcome = 'refuted') AS refuted,
		countIf(f.outcome = 'deferred') AS deferred, countIf(f.outcome = 'superseded') AS superseded,
		countIf(f.outcome = '') AS open,
		countIf(f.outcome = 'fixed' AND h.seats > 1 AND NOT arrayExists(x -> (tupleElement(x, 1), tupleElement(x, 2)) != (f.harness, f.seat)
			AND tupleElement(x, 3) = f.path
			AND (tupleElement(x, 4) IS NULL OR f.line IS NULL OR abs(toInt64(tupleElement(x, 4)) - toInt64(f.line)) <= 3), g.raised))
			AS unique_fixed
	FROM findings AS f
	LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (f.id, f.unresolved, f.number, f.head)
	LEFT JOIN raised AS g ON (g.id, g.unresolved, g.number, g.head) = (f.id, f.unresolved, f.number, f.head)
	GROUP BY id, unresolved, number, harness, session, round
),
reviewing AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions WHERE notEmpty(parent) AND role = 'reviewing'
),
children AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost,
		min(cost_complete) AS cost_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
),
unscoped AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, size
	FROM v_pulls
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
bugs AS (
	SELECT repository_id AS id, culprit AS number, count() AS bugs
	FROM v_breakage_links WHERE culprit != 0 GROUP BY id, number
)
SELECT multiIf(r.id = 0, r.unresolved, mapContains(names, r.id), names[r.id],
		holders[any(r.repository)] IN (0, r.id), any(r.repository), concat(any(r.repository), ' (id ', toString(r.id), ')'))
		AS repository,
	r.id AS repository_id, r.number AS number, any(nullIf(p.title, '')) AS title,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url,
	any(if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at)) AS landed_at, coalesce(p.size, s.size) AS size,
	r.harness AS harness, r.model AS model, r.effort AS effort, r.seat AS seat,
	concat('reviewer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort, ':', seat) AS cell,
	-- Merge each cell's earliest draws across the seat, even when a restart changed model or effort.
	mapApply((k, v) -> (k, v.3), minMap(minMap(mapApply((k, v) -> (k, (s.start, s.session, v)), s.experiments)))
		OVER (PARTITION BY r.id, r.unresolved, r.number, r.harness, r.seat)) AS experiments,
	count() AS rounds, toInt64(sum(o.raised)) - toInt64(sum(o.superseded)) AS findings, sum(o.fixed) AS fixed, sum(o.refuted) AS refuted,
	sum(o.deferred) AS deferred, sum(o.superseded) AS superseded, sum(o.open) AS open, sum(o.unique_fixed) AS unique_fixed,
	(max(h.seats) > 1)::Bool AS shared,
	(countIf(r.score <= 3) > 0)::Bool AS wrong_approach, any(ifNull(b.bugs, 0)) AS missed_bugs,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost,
	if(mapContains(multipliers, r.model), cost / multipliers[r.model], NULL) AS sub_cost,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds
FROM rounds AS r
LEFT JOIN by_round AS o ON (o.id, o.unresolved, o.number, o.harness, o.session, o.round)
	= (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
LEFT JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.session AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.session AND u.id = r.id
	AND u.unresolved = r.unresolved
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (r.id, r.unresolved, r.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (r.id, r.unresolved, r.number)
LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (r.id, r.unresolved, r.number, r.head)
LEFT JOIN bugs AS b ON (b.id, b.number) = (r.id, r.number)
WHERE r.seat != 'shadow'
GROUP BY r.id, r.unresolved, r.number, size, r.harness, r.model, r.effort, r.seat
COMMENT 'Dashboard: each reviewer seat''s rounds, API list-price and $200 subscription-effective cost, findings by outcome (superseded and open apart), wrong-approach score, unique fixed catches, and missed escaped bugs on each PR it reviewed';

-- when its first writing session started; the plan-advice draw (`plan_advice`, null where no writing session recorded one) of its first writing session to
-- record one, at that session's routed size; whether any of its writing sessions fell past a routed entry; and its
-- lifetime cost, reviews, hand-back, and escapes. A PR is mature for a window once it landed that many days ago; it
-- escaped within it when a breakage, as maintainer corrections leave it, names it in that many days after landing.
CREATE OR REPLACE VIEW ui_writer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
-- Releases embed X.Y.Z (0.39.13 was the last tag before the M share changed). Flakes embed a short
-- main commit. Resolve those against Quest's push history, never the date a session ran an old build.
builds AS (
	SELECT left(commit, 7) AS rev, min(pushed_at) AS pushed
	FROM quest_trees WHERE repository = 'kixel-ai/quest' GROUP BY rev HAVING uniqExact(commit) = 1
),
writing AS (
	SELECT harness, session, start, role, size, rules_version, arm, cohort, repository, pulls,
		if(notEmpty(experiments), experiments,
			if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS assignments,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved,
		JSONLength(raw, 'routing', 'passed') > 0 AS fell,
		JSONExtract(raw, 'routing', 'planAdvice', 'Nullable(Bool)') AS advice,
		arrayFilter(m -> tupleElement(m, 1) IS NOT NULL,
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost')), models)) AS priced,
		if(empty(priced), [(model, effort, toFloat64(0))], priced) AS spent
	FROM sessions FINAL
	WHERE role IN ('implementing', 'iterating') AND notEmpty(pulls)
),
spend AS (
	SELECT id, unresolved, number, harness, ifNull(tupleElement(s, 1), 'unknown') AS model,
		ifNull(tupleElement(s, 2), 'unknown') AS effort, sum(tupleElement(s, 3) / length(pulls)) AS cost
	FROM writing ARRAY JOIN pulls AS number ARRAY JOIN spent AS s
	GROUP BY id, unresolved, number, harness, model, effort
),
writers AS (
	SELECT id, unresolved, number, argMax((harness, model, effort), (model != 'unknown', cost, harness, model, effort)) AS writer
	FROM spend GROUP BY id, unresolved, number
),
firsts AS (
	SELECT id, unresolved, number, any(repository) AS seen, min(start) AS started_at,
		-- A later session may enroll in another experiment. Keep each ID's earliest draw independently.
		mapApply((k, v) -> (k, v.4), minMap(mapApply((k, v) -> (k, (start, harness, session, v)), assignments))) AS experiments,
		argMinIf(arm, start, arm IS NOT NULL) AS first_arm,
		argMinIf(cohort, start, arm IS NOT NULL) AS first_cohort, max(fell) AS any_fell,
		argMinIf(size, start, role = 'implementing') AS routed_size,
		argMin((advice, size, rules_version), (advice IS NULL, start, harness, session)) AS draw
	FROM writing ARRAY JOIN pulls AS number
	GROUP BY id, unresolved, number
),
-- A seat that restarts in a fresh session numbers its rounds from 1 again, so only its first session's first round
-- counts toward the writer's first-round findings.
seats AS (
	SELECT r.id AS id, r.unresolved AS unresolved, r.number AS number, uniqExact(r.session, r.round) AS rounds,
		argMin(r.findings, (if(s.session = '', r.named_at, s.start), r.round)) AS first_findings
	FROM v_review_rounds AS r LEFT JOIN (SELECT harness, session, start FROM v_sessions) AS s
		ON s.harness = r.harness AND s.session = r.session
	WHERE r.seat != 'shadow'
	GROUP BY id, unresolved, number, r.harness, r.seat
),
reviews AS (
	SELECT id, unresolved, number, sum(rounds) AS rounds, sum(first_findings) AS first_round_findings
	FROM seats GROUP BY id, unresolved, number
),
-- A PR its writer handed back: a writing session's decision on it while its body held `## Waiting` items, which
-- `quest ready` strips from the body once settled, so the decision keeps what the body loses; or waits in its body
-- now, which a writer that recorded no decision leaves.
asked AS (
	SELECT DISTINCT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, assumeNotNull(number) AS number
	FROM decisions FINAL WHERE role IN ('implementing', 'iterating') AND waiting > 0 AND number IS NOT NULL
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
escapes AS (
	SELECT l.id AS id, l.number AS number,
		countIf(b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped_7d,
		countIf(b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 28 DAY) > 0 AS escaped_28d
	FROM landed AS l INNER JOIN v_breakage_links AS b ON b.repository_id = l.id AND b.culprit = l.number
	WHERE l.id != 0
	GROUP BY id, number
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, quest, size,
		notEmpty(waits) AS waiting
	FROM v_pulls
),
costs AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, total_cost, total_cost_complete
	FROM v_pr_cost
)
SELECT multiIf(w.id = 0, w.unresolved, mapContains(names, w.id), names[w.id],
		holders[f.seen] IN (0, w.id), f.seen, concat(f.seen, ' (id ', toString(w.id), ')')) AS repository,
	w.id AS repository_id, w.number AS number, nullIf(p.title, '') AS title, p.quest AS quest,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(w.number)), NULL) AS pr_url,
	coalesce(p.size, f.routed_size) AS size, tupleElement(w.writer, 1) AS harness, tupleElement(w.writer, 2) AS model,
	tupleElement(w.writer, 3) AS effort,
	concat('writer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort) AS cell,
	nullIf(f.first_arm, '') AS arm, nullIf(f.first_cohort, '') AS cohort, f.experiments AS experiments, f.draw.1 AS plan_advice,
	multiIf(match(f.draw.3, '^[0-9]+[.][0-9]+[.][0-9]+$'),
		multiIf(arrayMap(n -> toUInt32OrZero(n), splitByChar('.', f.draw.3)) > [0, 39, 13], 2,
			arrayMap(n -> toUInt32OrZero(n), splitByChar('.', f.draw.3)) >= [0, 39, 3], 1, 0),
		b.pushed >= toDateTime('2026-12-13 20:19:35', 'UTC'), 2,
		b.pushed >= toDateTime('2026-12-09 20:17:47', 'UTC'), 1, 0) AS advice_phase,
	if(plan_advice IS NULL, NULL, f.draw.2) AS advice_size, f.any_fell::Bool AS fell_through,
	f.started_at AS started_at, (r.rounds > 0)::Bool AS reviewed, r.rounds AS rounds,
	r.first_round_findings AS first_round_findings,
	((w.id, w.unresolved, w.number) IN (SELECT id, unresolved, number FROM asked) OR p.waiting)::Bool AS handed_back,
	if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at) AS landed_at,
	c.total_cost AS total_cost, c.total_cost_complete AS total_cost_complete,
	ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)::Bool AS mature_7d, (mature_7d AND e.escaped_7d)::Bool AS escaped_7d,
	ifNull(landed_at <= now64(3) - INTERVAL 28 DAY, false)::Bool AS mature_28d, (mature_28d AND e.escaped_28d)::Bool AS escaped_28d
FROM writers AS w
INNER JOIN firsts AS f ON (f.id, f.unresolved, f.number) = (w.id, w.unresolved, w.number)
LEFT JOIN builds AS b ON b.rev = f.draw.3
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (w.id, w.unresolved, w.number)
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (w.id, w.unresolved, w.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (w.id, w.unresolved, w.number)
LEFT JOIN escapes AS e ON (e.id, e.number) = (w.id, w.number)
LEFT JOIN costs AS c ON (c.id, c.unresolved, c.number) = (w.id, w.unresolved, w.number)
COMMENT 'Dashboard: each written PR''s writer that ran (most writing spend), first arm, recorded plan-advice draw, fall-through, lifetime cost with later fixes, review rounds, first-round findings, hand-back, and mature 7- and 28-day escapes';

-- Fresh advisor-accepted rounds upload with `outcome = 'findings accepted'` and `accepted_by = 'advisor'`.
-- Preserve the original ruling timestamp for closed dismissals in those rounds instead of `NULL`, taking the
-- earliest verified upload from `verified_review_runs` (which keeps each status distinct, so same-head advisor
-- replays cannot overwrite the original `named_at` with the replay time) before falling back to `v_review_runs`,
-- while continuing to exclude maintainer `--accept` replays.
CREATE OR REPLACE VIEW v_dispute_rulings AS
WITH RECURSIVE (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT aliases FROM v_alias_lookup) AS aliases,
-- Replacing a PR reposts the same session's rounds. Attribute each ruling to its first surviving PR.
disputes AS (
	SELECT id, unresolved, round_id, finding, non_accepted_at, advisor_at, first.1 AS posted, first.2 AS number,
		JSONExtractString(first.3, 'path') AS path, JSONExtractString(first.3, 'title') AS title,
		nullIf(JSONExtractString(first.3, 'peer', 'harness'), '') AS peer_harness,
		nullIf(JSONExtractString(first.3, 'peer', 'model'), '') AS peer_model,
		JSONExtractString(first.3, 'ruling', 'harness') AS tiebreaker_harness,
		JSONExtractString(first.3, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(first.3, 'ruling', 'verdict') AS verdict,
		JSONExtractBool(first.3, 'ruling', 'closed') AS closed,
		JSONExtractBool(first.3, 'ruling', 'irreversible') AS irreversible,
		JSONExtractString(first.3, 'ruling', 'reason') AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM (
		SELECT id, unresolved, JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
			argMin((repository, number, d), (named_at, number)) AS first,
			minOrNullIf(named_at, outcome != 'findings accepted') AS non_accepted_at,
			minOrNullIf(named_at, outcome = 'findings accepted' AND ifNull(accepted_by, '') = 'advisor') AS advisor_at
		FROM v_review_runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
		WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') IN ('dismiss', 'uphold')
		GROUP BY id, unresolved, round_id, finding
	)
),
-- `review_runs` replaces a same-head replay in place, losing the first upload's `named_at`.
-- `verified_review_runs` keys by `review_status` and `outcome`, preserving the earliest attested ruling time
-- across replays (advisor-accepted runs carry a non-null `review_order`, while maintainer `--accept` runs do not).
verified_disputes AS (
	SELECT repository_id AS id, '' AS unresolved,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		minOrNull(named_at) AS first_at
	FROM verified_review_runs FINAL ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE repository_id != 0 AND disputes != '[]'
		AND JSONExtractString(d, 'ruling', 'verdict') IN ('dismiss', 'uphold')
		AND (outcome != 'findings accepted' OR review_order IS NOT NULL)
	GROUP BY id, unresolved, round_id, finding
),
-- A rename can split a chain across names. Resolve each edge through its own source round.
-- Keep posts under both names when the same round was reposted after the rename.
posted_rounds AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_rounds FINAL
),
carries AS (
	SELECT DISTINCT r.id AS id, r.unresolved AS unresolved,
		concat(s.harness, ':', s.session, ':', toString(s.round)) AS round_id, s.finding AS finding,
		assumeNotNull(s.carried_round) AS to_round, assumeNotNull(s.carried_finding) AS to_finding,
		(r.id, r.unresolved, to_round, to_finding) IN (SELECT id, unresolved, round_id, finding FROM disputes) AS disputed
	FROM finding_supersessions AS s FINAL
	INNER JOIN posted_rounds AS r ON (r.repository, r.number, r.harness, r.session, r.round)
		= (s.repository, s.number, s.harness, s.session, s.round)
	WHERE s.carried_round IS NOT NULL
),
-- Walk back from verified deferrals and from the predecessors of fresh disputes.
-- Each walk stops at the nearest dispute, which starts its own walk for earlier links.
events AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, toNullable(named_at) AS accepted_at,
		accepted_by,
		concat(harness, ':', session, ':', toString(round)) AS round_id, finding
	FROM finding_acceptances FINAL
	UNION ALL
	SELECT id, unresolved, NULL, '', round_id, finding FROM carries WHERE disputed
),
traced AS (
	SELECT *, [(round_id, finding)] AS trail FROM events
	UNION ALL
	SELECT c.id, c.unresolved, c.accepted_at, c.accepted_by, e.round_id, e.finding, arrayPushBack(c.trail, (e.round_id, e.finding))
	FROM traced AS c
	INNER JOIN carries AS e ON e.id = c.id AND e.unresolved = c.unresolved
		AND e.to_round = c.round_id AND e.to_finding = c.finding
	WHERE NOT e.disputed AND NOT has(c.trail, (e.round_id, e.finding))
),
resolutions AS (
	SELECT id, unresolved, round_id, finding, max(isNull(accepted_at)) AS superseded, min(accepted_at) AS deferred_at,
		if(has(groupArrayIf(accepted_by, accepted_at IS NOT NULL), 'maintainer'), 'maintainer',
			argMinIf(accepted_by, accepted_at, accepted_at IS NOT NULL)) AS deferred_by
	FROM traced GROUP BY id, unresolved, round_id, finding
),
-- The writer ui_writer_pulls names from per-model spend, so the routing and dispute views agree on a PR's writer.
writers AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, (harness, model, effort) AS writer
	FROM ui_writer_pulls
)
SELECT multiIf(x.id = 0, x.posted, mapContains(names, x.id), names[x.id],
		holders[x.posted] IN (0, x.id), x.posted, concat(x.posted, ' (id ', toString(x.id), ')')) AS repository,
	x.id AS repository_id, x.number AS number, x.round_id AS round_id, x.finding AS finding, x.path AS path, x.title AS title,
	multiIf(a.superseded, 'superseded', x.closed, 'tiebreaker',
		a.deferred_at IS NOT NULL, if(a.deferred_by = 'advisor', 'advisor', 'maintainer'),
		x.verdict = 'uphold', 'tiebreaker',
		'handed-back') AS ruled_by,
	multiIf(ruled_by IN ('handed-back', 'superseded'), NULL, ruled_by = 'tiebreaker' AND x.verdict = 'uphold', 'reviewer', 'refuter') AS sided_with,
	multiIf(
		ruled_by = 'tiebreaker',
			coalesce(
				if(x.non_accepted_at IS NOT NULL AND v.first_at IS NOT NULL,
					toNullable(least(assumeNotNull(x.non_accepted_at), assumeNotNull(v.first_at))),
					coalesce(x.non_accepted_at, v.first_at)),
				x.advisor_at),
		ruled_by IN ('maintainer', 'advisor'), a.deferred_at,
		NULL) AS ruled_at,
	x.round_harness AS round_harness, x.round_session AS round_session, x.round_number AS round_number,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, nullIf(rr.effort, '') AS raising_effort,
	x.peer_harness AS peer_harness, x.peer_model AS peer_model,
	x.tiebreaker_harness AS tiebreaker_harness, x.tiebreaker_model AS tiebreaker_model, x.verdict AS tiebreaker_verdict,
	toBool(x.closed) AS tiebreaker_closed, toBool(x.irreversible) AS irreversible, x.reason AS tiebreaker_reason,
	nullIf(tupleElement(w.writer, 1), '') AS writer_harness, nullIf(tupleElement(w.writer, 2), '') AS writer_model,
	nullIf(tupleElement(w.writer, 3), '') AS writer_effort
FROM disputes AS x
LEFT JOIN verified_disputes AS v ON (v.id, v.unresolved, v.round_id, v.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
LEFT JOIN resolutions AS a ON (a.id, a.unresolved, a.round_id, a.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
	AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
LEFT JOIN writers AS w ON w.id = x.id AND w.unresolved = x.unresolved AND w.number = x.number
COMMENT 'Each tiebreaker-ruled dispute once: who settled it (tiebreaker, maintainer, advisor, handed-back, or superseded), the side taken (reviewer, or refuter: the writer or peer), its round, seats and writer';

-- Sum the counts before computing rates across seats or models.
CREATE OR REPLACE VIEW v_dispute_win_rates AS
WITH 1.96 AS z, reviewer_wins / rulings AS p,
	z * sqrt(p * (1 - p) / rulings + z * z / (4 * rulings * rulings)) AS spread
SELECT seat, raising_model, count() AS rulings, countIf(sided_with = 'reviewer') AS reviewer_wins,
	countIf(sided_with = 'refuter') AS refuter_wins,
	countIf(ruled_by = 'tiebreaker') AS tiebreaker_rulings, countIf(ruled_by = 'maintainer') AS maintainer_rulings,
	countIf(ruled_by = 'advisor') AS advisor_rulings,
	100 * p AS reviewer_win_pct,
	100 * (p + z * z / (2 * rulings) - spread) / (1 + z * z / rulings) AS reviewer_win_low_pct,
	100 * (p + z * z / (2 * rulings) + spread) / (1 + z * z / rulings) AS reviewer_win_high_pct
FROM v_dispute_rulings
WHERE sided_with IS NOT NULL
GROUP BY seat, raising_model
COMMENT 'Lifetime settled dispute rulings per raising seat and model: how often the ruling sided with the raising reviewer, with its 95% Wilson interval';

CREATE OR REPLACE VIEW v_model_throughput AS
WITH source AS (
 SELECT model,host,end,duration_ms,output_tokens,role,
  tupleElement(timing, 'active_ms') AS active_ms,
  toStartOfHour(end) AS hour,
  end >= now64(3)-INTERVAL 2 HOUR AS recent
 FROM sessions FINAL
 WHERE model IS NOT NULL
  AND end >= now64(3)-INTERVAL 7 DAY-INTERVAL 2 HOUR
  AND end <= now64(3)
), grouped AS (
 SELECT model,
  countIf(recent AND active_ms > 0) AS recent_sessions,
  countIf(NOT recent AND active_ms > 0) AS baseline_sessions,
  sumIf(output_tokens,recent AND active_ms > 0) / nullIf(sumIf(assumeNotNull(active_ms),recent AND active_ms > 0) / 1000,0) AS recent_throughput,
  sumIf(output_tokens,NOT recent AND active_ms > 0) / nullIf(sumIf(assumeNotNull(active_ms),NOT recent AND active_ms > 0) / 1000,0) AS baseline_throughput,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent) AS recent_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent) AS recent_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent) AS baseline_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent) AS baseline_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent AND role='reviewing') AS recent_reviewing_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent AND role='reviewing') AS recent_reviewing_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent AND role='reviewing') AS baseline_reviewing_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent AND role='reviewing') AS baseline_reviewing_p90,
  groupArrayIf(host,recent) AS hosts,
  max(end) AS latest_at,
  sumMapIf([hour],[toUInt64(output_tokens)],[toUInt64(ifNull(active_ms,0))],active_ms > 0) AS hourly
 FROM source GROUP BY model
), projected AS (
 SELECT *,
  if(recent_sessions < 10 OR baseline_sessions < 10,'insufficient-data',
   if(recent_throughput < 0.35*baseline_throughput,'degraded','ok')) AS status,
  arrayMap((h,t,a) -> (h,t/nullIf(a/1000,0)), hourly.1, hourly.2, hourly.3) AS hourly_values
 FROM grouped
)
SELECT model,status,
 if(status='degraded' AND notEmpty(arrayFilter(x -> x.1 >= toStartOfHour(now64(3)-INTERVAL 2 HOUR) AND x.2 < 0.35*baseline_throughput,hourly_values)),tupleElement(arrayMin(arrayFilter(x -> x.1 >= toStartOfHour(now64(3)-INTERVAL 2 HOUR) AND x.2 < 0.35*baseline_throughput,hourly_values)),1),NULL) AS degraded_since,
 recent_sessions,baseline_sessions,recent_throughput,baseline_throughput,
 recent_p50,recent_p90,baseline_p50,baseline_p90,
 recent_reviewing_p50,recent_reviewing_p90,baseline_reviewing_p50,baseline_reviewing_p90,
 arrayMap(x -> x.2, arraySlice(arraySort(x -> (-x.1,x.2), arrayMap(host -> (countEqual(hosts,host),host), arrayDistinct(hosts))),1,5)) AS top_hosts,
 latest_at,
 arraySort(x -> x.1, arrayFilter(x -> x.1 >= toStartOfHour(now64(3))-INTERVAL 7 DAY AND x.1 <= toStartOfHour(now64(3)), hourly_values)) AS hourly_trend
FROM projected
COMMENT 'Single-pass per-model throughput and duration metrics';

CREATE OR REPLACE VIEW v_review_scores AS
WITH landed AS (
	SELECT repository_id AS id, number, min(landed_at) AS landed_at
	FROM v_landed WHERE repository_id != 0 GROUP BY id, number
), mature AS (
	SELECT l.id AS id, l.number AS number,
		countIf(b.culprit != 0 AND b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped
	FROM landed AS l LEFT JOIN v_breakage_links AS b ON b.repository_id = l.id AND b.culprit = l.number
	WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
	GROUP BY l.id, l.number
)
SELECT toMonday(if(s.session = '', r.named_at, s.start)) AS week, r.seat AS seat, r.model AS model, r.effort AS effort,
	r.score AS score, count() AS rounds,
	uniqExactIf((r.id, r.number), m.id != 0) AS mature_prs,
	uniqExactIf((r.id, r.number), m.escaped) AS escaped_prs_7d
FROM v_review_rounds AS r LEFT JOIN (SELECT harness, session, start FROM v_sessions) AS s
	ON s.harness = r.harness AND s.session = r.session
LEFT JOIN mature AS m ON r.id = m.id AND r.number = m.number
WHERE r.seat != 'shadow' AND r.score IS NOT NULL
GROUP BY week, seat, model, effort, score
ORDER BY week, seat, model, effort, score
COMMENT 'Weekly gating reviewer score distributions with distinct PRs aged seven days and those with escapes in their first week, per score bucket';

-- A tie prefers the row not reported gone, so a wrong host's report that beat the take here never marks its owner.
CREATE OR REPLACE VIEW v_hold_owners AS
SELECT repository_id, number, key, owner.1 AS harness, owner.2 AS session, owner.3 AS person, owner.4 AS host,
	owner.5 AS at, owner.6 AS gone_at
FROM (
	SELECT repository_id, number, key,
		argMax((harness, session, person, host, at, gone), (at, isNull(gone), harness, session, person, host)) AS owner
	FROM (SELECT * EXCEPT gone_at, if(gone_at >= at, gone_at, NULL) AS gone FROM holds FINAL)
	GROUP BY repository_id, number, key
)
COMMENT 'Each PR hold''s newest owner; a NULL gone_at means unknown, never alive';
