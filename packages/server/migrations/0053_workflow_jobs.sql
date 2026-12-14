-- Keep complementary evidence even within one status. A replacement can only discard a row
-- with the same set of present fields, so a background merge cannot erase a runner or time.
CREATE TABLE IF NOT EXISTS workflow_jobs (
	repository_id UInt64,
	run_id UInt64,
	run_attempt UInt32,
	job_id UInt64,
	workflow_name Nullable(String),
	job_name String,
	head_branch Nullable(String),
	status Enum8('waiting' = 1, 'queued' = 2, 'in_progress' = 3, 'completed' = 4),
	conclusion Nullable(String),
	created_at Nullable(DateTime64(3, 'UTC')),
	started_at Nullable(DateTime64(3, 'UTC')),
	completed_at Nullable(DateTime64(3, 'UTC')),
	runner_group_name Nullable(String),
	runner_name Nullable(String),
	labels Array(String),
	html_url String,
	delivery String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, run_id, run_attempt, job_id, status,
	isNotNull(conclusion), isNotNull(created_at), isNotNull(started_at), isNotNull(completed_at),
	isNotNull(runner_group_name), isNotNull(runner_name), isNotNull(workflow_name), isNotNull(head_branch));

CREATE TABLE IF NOT EXISTS workflow_runs (
	repository_id UInt64,
	run_id UInt64,
	run_attempt UInt32,
	workflow_path Nullable(String),
	event Nullable(String),
	head_branch Nullable(String),
	status Enum8('requested' = 1, 'waiting' = 2, 'pending' = 3, 'queued' = 4, 'in_progress' = 5, 'completed' = 6),
	created_at Nullable(DateTime64(3, 'UTC')),
	updated_at Nullable(DateTime64(3, 'UTC')),
	delivery String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
	version UInt64 MATERIALIZED toUInt64(ifNull(toUnixTimestamp64Milli(coalesce(updated_at, created_at)), 0)) * 8 + toUInt64(status)
) ENGINE = ReplacingMergeTree(version)
ORDER BY (repository_id, run_id, run_attempt);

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
		SELECT arrayJoin(['sessions', 'review_runs', 'decisions', 'pulls', 'quest_trees', 'ci_runs', 'ci_stages',
			'queue_events', 'queue_snapshots', 'host_gate_runs', 'cache_savings', 'breakage_reports', 'app_repositories',
			'workflow_jobs', 'workflow_runs'])
			AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at, at AS observed,
			CAST(NULL, 'Nullable(Bool)') AS empty, empty AS staged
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
