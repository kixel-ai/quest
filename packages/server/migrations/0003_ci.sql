-- CI runs, test results, benchmarks, and merge-queue events, as CI and the `quest land` daemon push them.
-- One job of a CI run attempt, or a whole attempt (job '') as the backfill imports the legacy Worker's.
CREATE TABLE IF NOT EXISTS ci_runs (
	repository LowCardinality(String),
	run_id UInt64,
	attempt UInt16,
	workflow LowCardinality(String),
	job String,
	event LowCardinality(String),
	branch String,
	commit FixedString(40),
	number Nullable(UInt32),
	status LowCardinality(String) COMMENT 'success, failure, cancelled, or skipped.',
	started_at DateTime64(3, 'UTC'),
	ended_at DateTime64(3, 'UTC'),
	duration_ms UInt64 MATERIALIZED toUInt64(greatest(0, dateDiff('millisecond', started_at, ended_at))),
	host LowCardinality(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(started_at)
ORDER BY (repository, run_id, attempt, job)
COMMENT 'CI jobs by run attempt';

-- One test's result in a CI job, as its JUnit report gave it.
CREATE TABLE IF NOT EXISTS junit_results (
	repository LowCardinality(String),
	run_id UInt64,
	attempt UInt16,
	job String,
	started_at DateTime64(3, 'UTC'),
	branch String,
	commit FixedString(40),
	task LowCardinality(String),
	crate LowCardinality(String) DEFAULT '',
	suite String,
	test String,
	status LowCardinality(String) COMMENT 'passed, failed, flaky (failed then passed on retry), or skipped.',
	duration_ms Nullable(UInt64),
	message String DEFAULT '',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(started_at)
ORDER BY (repository, run_id, attempt, job, task, crate, suite, test)
COMMENT 'Per-test JUnit results, failures and flakes included';

-- One benchmark sample (a Bencher-style series point) from a CI job.
CREATE TABLE IF NOT EXISTS benchmarks (
	repository LowCardinality(String),
	branch String,
	commit FixedString(40),
	run_id UInt64,
	attempt UInt16,
	job String,
	at DateTime64(3, 'UTC'),
	benchmark String,
	measure LowCardinality(String),
	unit LowCardinality(String),
	value Float64,
	lower Nullable(Float64),
	upper Nullable(Float64),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (repository, branch, benchmark, measure, unit, at, run_id, attempt, job)
COMMENT 'Benchmark series points by repository, branch, benchmark, measure, and unit';

-- A merge-queue candidate's state change, as `quest land` emits it.
CREATE TABLE IF NOT EXISTS queue_events (
	repository LowCardinality(String),
	base LowCardinality(String),
	number UInt32,
	candidate FixedString(40),
	state LowCardinality(String) COMMENT 'queued, testing, landed, or dropped.',
	at DateTime64(3, 'UTC'),
	duration_ms Nullable(UInt64) COMMENT 'How long the candidate spent in the state it left, when known.',
	reason Nullable(String),
	host LowCardinality(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (repository, base, number, at, candidate, state)
COMMENT 'Merge queue candidate states from quest land';
