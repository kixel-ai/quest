-- Partition the hot tables by month, so a read of recent rows skips old partitions, and drop what expires cheaply.
-- pull_events, host_gate_runs, host_observations and queue_events already are.
--
-- A partition key cannot be altered, so each table is copied, checked, and swapped in place. Only the swap changes the
-- live table, and either side of it holds every row, so a run that stopped anywhere starts over safely.
--
-- A row's month can move between versions, such as a session that runs past midnight on the 31st. FINAL still keeps one:
-- it compares versions across partitions and prunes them only afterwards.

-- What readers took from sessions.raw, typed so that they no longer decompress it. Each defaults to the record sent, both
-- for the rows copied below and at ingest.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS fell Bool DEFAULT JSONLength(raw, 'routing', 'passed') > 0
		COMMENT 'Whether its routing passed over an entry ranked above the one it ran.',
	ADD COLUMN IF NOT EXISTS model_unpriced_codes Array(Tuple(model Nullable(String), codes Array(String)))
		-- Named tuples convert by name, which would drop unpricedCodes, so each goes through an unnamed one.
		DEFAULT arrayFilter(m -> notEmpty(m.2), arrayMap(m -> CAST((m.1, m.2), 'Tuple(model Nullable(String), codes Array(String))'),
			JSONExtract(raw, 'models', 'Array(Tuple(model Nullable(String), unpricedCodes Array(String)))')))
		COMMENT 'Each model token-max could not fully price, with its pricing gaps. Empty when none reported.';

CREATE OR REPLACE TABLE sessions_monthly AS sessions ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(end)
ORDER BY (harness, session)
COMMENT 'One agent session per (harness, session); read v_sessions';
INSERT INTO sessions_monthly SELECT * FROM sessions SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM sessions FINAL) != (SELECT count() FROM sessions_monthly FINAL), 'sessions: the monthly copy differs');
EXCHANGE TABLES sessions AND sessions_monthly;
DROP TABLE IF EXISTS sessions_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE workflow_jobs_monthly AS workflow_jobs ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(coalesce(created_at, ingested_at))
ORDER BY (repository_id, run_id, run_attempt, job_id, status, isNotNull(conclusion), isNotNull(created_at), isNotNull(started_at), isNotNull(completed_at), isNotNull(runner_group_name), isNotNull(runner_name), isNotNull(workflow_name), isNotNull(head_branch));
INSERT INTO workflow_jobs_monthly SELECT * FROM workflow_jobs SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM workflow_jobs FINAL) != (SELECT count() FROM workflow_jobs_monthly FINAL), 'workflow_jobs: the monthly copy differs');
EXCHANGE TABLES workflow_jobs AND workflow_jobs_monthly;
DROP TABLE IF EXISTS workflow_jobs_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE workflow_runs_monthly AS workflow_runs ENGINE = ReplacingMergeTree(version) PARTITION BY toYYYYMM(coalesce(created_at, ingested_at))
ORDER BY (repository_id, run_id, run_attempt);
INSERT INTO workflow_runs_monthly SELECT * FROM workflow_runs SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM workflow_runs FINAL) != (SELECT count() FROM workflow_runs_monthly FINAL), 'workflow_runs: the monthly copy differs');
EXCHANGE TABLES workflow_runs AND workflow_runs_monthly;
DROP TABLE IF EXISTS workflow_runs_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE pulls_monthly AS pulls ENGINE = ReplacingMergeTree(rank) PARTITION BY toYYYYMM(opened_at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), number)
COMMENT 'Latest PR state from payload-only webhooks, by repository ID; read v_pulls';
INSERT INTO pulls_monthly SELECT * FROM pulls SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM pulls FINAL) != (SELECT count() FROM pulls_monthly FINAL), 'pulls: the monthly copy differs');
EXCHANGE TABLES pulls AND pulls_monthly;
DROP TABLE IF EXISTS pulls_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE review_runs_monthly AS review_runs ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(named_at)
ORDER BY (repository, number, head, run)
COMMENT 'One quest review run per PR head';
INSERT INTO review_runs_monthly SELECT * FROM review_runs SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM review_runs FINAL) != (SELECT count() FROM review_runs_monthly FINAL), 'review_runs: the monthly copy differs');
EXCHANGE TABLES review_runs AND review_runs_monthly;
DROP TABLE IF EXISTS review_runs_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE review_rounds_monthly AS review_rounds ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(named_at)
ORDER BY (repository, number, harness, session, round)
COMMENT 'One reviewer seat round; join review_findings on (repository, number, harness, session, round)';
INSERT INTO review_rounds_monthly SELECT * FROM review_rounds SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM review_rounds FINAL) != (SELECT count() FROM review_rounds_monthly FINAL), 'review_rounds: the monthly copy differs');
EXCHANGE TABLES review_rounds AND review_rounds_monthly;
DROP TABLE IF EXISTS review_rounds_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE review_findings_monthly AS review_findings ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(ingested_at)
ORDER BY (repository, number, harness, session, round, note, finding)
COMMENT 'Review findings and notes; outcomes are in finding_outcomes';
INSERT INTO review_findings_monthly SELECT * FROM review_findings SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM review_findings FINAL) != (SELECT count() FROM review_findings_monthly FINAL), 'review_findings: the monthly copy differs');
EXCHANGE TABLES review_findings AND review_findings_monthly;
DROP TABLE IF EXISTS review_findings_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE holds_monthly AS holds ENGINE = AggregatingMergeTree PARTITION BY toYYYYMM(at)
ORDER BY (repository_id, number, key, harness, session, person, host)
COMMENT 'Sessions that held a PR, by hold; posts merge to the latest times in any order. v_hold_owners reads each hold''s current owner';
INSERT INTO holds_monthly SELECT * FROM holds SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM holds FINAL) != (SELECT count() FROM holds_monthly FINAL), 'holds: the monthly copy differs');
EXCHANGE TABLES holds AND holds_monthly;
DROP TABLE IF EXISTS holds_monthly SETTINGS max_table_size_to_drop = 0;

CREATE OR REPLACE TABLE queue_snapshots_monthly AS queue_snapshots ENGINE = ReplacingMergeTree(at) PARTITION BY toYYYYMM(at)
ORDER BY (repository_id, base)
COMMENT 'Latest land daemon poll of eligible queued and testing PRs';
INSERT INTO queue_snapshots_monthly SELECT * FROM queue_snapshots SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM queue_snapshots FINAL) != (SELECT count() FROM queue_snapshots_monthly FINAL), 'queue_snapshots: the monthly copy differs');
EXCHANGE TABLES queue_snapshots AND queue_snapshots_monthly;
DROP TABLE IF EXISTS queue_snapshots_monthly SETTINGS max_table_size_to_drop = 0;
