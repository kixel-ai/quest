-- Times are fractional milliseconds, as cgroups count microseconds; byte and path counts stay whole.
-- Missing measurements stay null: in particular, an uninstrumented build is not a cache hit.
ALTER TABLE ci_runs
	ADD COLUMN IF NOT EXISTS cpu_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS peak_memory_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS io_read_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS io_write_bytes Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS psi_cpu_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS psi_memory_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS psi_io_ms Nullable(Float64),
	ADD COLUMN IF NOT EXISTS nix_built_paths Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS nix_substituted_paths Nullable(UInt64),
	ADD COLUMN IF NOT EXISTS nix_downloaded_bytes Nullable(UInt64);

CREATE TABLE IF NOT EXISTS ci_stages (
	repository LowCardinality(String),
	run_id UInt64,
	attempt UInt16,
	workflow LowCardinality(String),
	job String,
	started_at DateTime64(3, 'UTC') COMMENT 'Start of the parent job.',
	stage String,
	status LowCardinality(String),
	wall_ms UInt64,
	cpu_ms Nullable(Float64),
	peak_memory_bytes Nullable(UInt64),
	nix_built_paths Nullable(UInt64),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, run_id, attempt, job, stage)
COMMENT 'Stage measurements within a CI job';

-- Replace the entire set, even when empty. Partitioning by time would strand previous polls across months.
CREATE TABLE IF NOT EXISTS queue_snapshots (
	repository_id UInt64,
	repository LowCardinality(String),
	base LowCardinality(String),
	at DateTime64(3, 'UTC'),
	entries Array(Tuple(number UInt32, enqueued_at DateTime64(3, 'UTC'), testing_since Nullable(DateTime64(3, 'UTC'))))
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, base)
COMMENT 'Latest land daemon poll of eligible queued and testing PRs';

CREATE OR REPLACE VIEW ui_queue_backlog AS
SELECT repository_id, repository, base, at, entries, length(entries) AS depth,
	arrayCount(e -> isNull(e.testing_since), entries) AS queued, depth - queued AS testing,
	dateDiff('millisecond', arrayReduce('minOrNull', arrayMap(e -> if(isNull(e.testing_since), e.enqueued_at, NULL), entries)), now64(3)) AS oldest_wait_ms,
	dateDiff('millisecond', arrayReduce('minOrNull', entries.testing_since), now64(3)) AS longest_build_ms
FROM queue_snapshots FINAL
WHERE at >= now64(3) - INTERVAL 7 DAY
COMMENT 'Live queues including empty polls, expiring after one week without a refresh';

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
