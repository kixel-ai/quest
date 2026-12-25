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
