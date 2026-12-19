-- Consolidated idempotent ClickHouse table and materialized-view schema.
-- Plain views are applied from views.sql on every startup.

-- Append-only agent telemetry. Each table is a ReplacingMergeTree on its natural key, versioned by `ingested_at`, so a
-- retried or resent post replaces its earlier copy; read through the `v_*` views, which hide the deduplication.
-- Tables keyed by an entity carry no partition, so `FINAL` deduplicates across all of it; time series partition by
-- the month of the instant their key holds.
-- One agent session's record (packages/core/src/core/record.ts), replaced by a resend under its harness and session.
CREATE TABLE IF NOT EXISTS sessions (
	harness LowCardinality(String),
	session String,
	parent Nullable(String),
	repository LowCardinality(String) COMMENT 'The base repository as lowercase `owner/repo`.',
	branch Nullable(String),
	quest Nullable(String),
	pulls Array(UInt32) COMMENT 'Its PRs in `repository`; its cost counts equally toward each.',
	role LowCardinality(String),
	size LowCardinality(Nullable(String)) COMMENT 'The routing''s quest size or review level, the entry it ran, and its writer A/B arm and cohort; null when unrouted.',
	model LowCardinality(Nullable(String)),
	effort LowCardinality(Nullable(String)),
	arm LowCardinality(Nullable(String)),
	cohort LowCardinality(Nullable(String)),
	models Array(Tuple(model Nullable(String), effort Nullable(String), input UInt64, cache_write UInt64, cache_read UInt64, output UInt64, cost Float64, complete Bool)) COMMENT 'Tokens and API list-price cost by model, and their totals.',
	input_tokens UInt64,
	cache_write_tokens UInt64,
	cache_read_tokens UInt64,
	output_tokens UInt64,
	cost Float64,
	complete Bool COMMENT 'False when `cost` is a lower bound.',
	start DateTime64(3, 'UTC'),
	end DateTime64(3, 'UTC'),
	duration_ms UInt64 MATERIALIZED toUInt64(greatest(0, dateDiff('millisecond', start, end))),
	waits Array(Tuple(kind LowCardinality(String), start DateTime64(3, 'UTC'), end DateTime64(3, 'UTC'), until Nullable(String))) COMMENT 'Its timed waits; empty when unread, as for a session on another host.',
	host LowCardinality(String) COMMENT 'The host that uploaded it, as its ingest token names it.',
	raw String COMMENT 'The record as sent, for fields without a column (gated runs, shell groups, the time split, passed-over entries).' CODEC(ZSTD(3)),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (harness, session)
COMMENT 'One agent session per (harness, session); read v_sessions';

-- Per-tool-call, shell-command, and future OpenTelemetry spans, linked to their session.
CREATE TABLE IF NOT EXISTS otel_spans (
	trace_id String,
	span_id String,
	parent_span_id String DEFAULT '',
	harness LowCardinality(String),
	session String,
	repository LowCardinality(String),
	name LowCardinality(String) COMMENT 'The tool or span name, such as `Bash` or `quest gate`.',
	kind LowCardinality(String) DEFAULT '',
	start DateTime64(6, 'UTC'),
	end DateTime64(6, 'UTC'),
	duration_us UInt64 MATERIALIZED toUInt64(greatest(0, dateDiff('microsecond', start, end))),
	status LowCardinality(String) DEFAULT '',
	attributes Map(LowCardinality(String), String),
	host LowCardinality(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(start)
ORDER BY (trace_id, span_id)
COMMENT 'Agent trace spans (tool calls, shell commands); join sessions on (harness, session)';

-- A host's heartbeat: the sessions it saw end since its last one, so a record never received shows as lost.
CREATE TABLE IF NOT EXISTS heartbeats (
	host LowCardinality(String),
	at DateTime64(3, 'UTC'),
	ended Array(Tuple(repository String, harness String, session String)),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (host, at)
COMMENT 'Host liveness and the sessions each host saw end';

-- Review, decision, and breakage records (packages/core/src/core/{reviews,decisions,breakage}.ts), each replaced by
-- a resend under the natural key its sender's store already replaces by.
-- One `quest review` run on a PR's head. `run` names it by its first round as `harness:session:round`, or is empty
-- for a run with no rounds, which only a low-risk head passes.
CREATE TABLE IF NOT EXISTS review_runs (
	repository LowCardinality(String),
	number UInt32,
	head FixedString(40),
	run String,
	base_ref LowCardinality(String),
	base_sha FixedString(40),
	level LowCardinality(Nullable(String)),
	tier LowCardinality(String) COMMENT 'The risk tier after review, the classifier''s own tier, and why.',
	classified LowCardinality(String),
	risk_reason String,
	risk_file Nullable(String),
	classifier_harness LowCardinality(Nullable(String)),
	classifier_model LowCardinality(Nullable(String)),
	classifier_effort LowCardinality(Nullable(String)),
	classifier_session Nullable(String),
	outcome LowCardinality(String) COMMENT 'passed, passed with no local reviewer, findings accepted, or findings open.',
	rules_version Nullable(String),
	escalation_cohort LowCardinality(Nullable(String)),
	escalation_arm LowCardinality(Nullable(String)),
	escalation_start LowCardinality(Nullable(String)),
	escalation_level LowCardinality(Nullable(String)),
	disputes String DEFAULT '[]' COMMENT 'The run''s disputes as sent, as JSON.',
	host LowCardinality(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, head, run)
COMMENT 'One quest review run per PR head';

-- One reviewing seat's round on a run's head.
CREATE TABLE IF NOT EXISTS review_rounds (
	repository LowCardinality(String),
	number UInt32,
	head FixedString(40),
	run String,
	harness LowCardinality(String),
	session String,
	round UInt16,
	model LowCardinality(String),
	effort LowCardinality(String),
	seat LowCardinality(String) COMMENT 'pick, shadow (gates nothing), second, or third.',
	score Nullable(UInt8),
	rationale Nullable(String),
	findings UInt16,
	notes UInt16,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round)
COMMENT 'One reviewer seat round; join review_findings on (repository, number, harness, session, round)';

-- One finding or low-severity note a round raised, numbered from 1 within its round (notes apart from findings).
CREATE TABLE IF NOT EXISTS review_findings (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	note Bool,
	finding UInt16,
	path String,
	line_start Nullable(UInt32),
	line_end Nullable(UInt32),
	severity LowCardinality(String),
	title String,
	body Nullable(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, note, finding)
COMMENT 'Review findings and notes; outcomes are in finding_outcomes';

-- How a posted finding settled, as a later round or the writer settled it.
CREATE TABLE IF NOT EXISTS finding_outcomes (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	finding UInt16,
	outcome LowCardinality(String) COMMENT 'fixed, refuted, or deferred.',
	reason String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, finding)
COMMENT 'Finding outcomes (fixed/refuted/deferred), keyed like review_findings';

-- One decision an agent made or surfaced, replaced by its repository, actor harness, session, surfacing, and ordinal
-- (the record's `index`).
CREATE TABLE IF NOT EXISTS decisions (
	repository LowCardinality(String),
	number Nullable(UInt32),
	harness LowCardinality(String),
	session String,
	surfaced Bool,
	ordinal UInt16,
	at DateTime64(3, 'UTC'),
	title String,
	role LowCardinality(String),
	model LowCardinality(String),
	effort LowCardinality(String),
	arm LowCardinality(Nullable(String)),
	cohort LowCardinality(Nullable(String)),
	category LowCardinality(String),
	recommended Nullable(String),
	picked Nullable(String),
	answer LowCardinality(Nullable(String)) COMMENT 'agreed, other-option, or override; null when unasked or unanswered.',
	prompts UInt32,
	waiting UInt32,
	answer_ms Nullable(UInt64),
	disputes String DEFAULT '[]' COMMENT 'Rulings on refuted findings for a review-dispute decision, as JSON.',
	rules_version String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, harness, session, surfaced, ordinal)
COMMENT 'Agent decision records and dispute rulings';

-- What a merged PR broke: a fix naming its culprit under `## Caused by`, or an incident a deploy or alert reported.
-- `repository` is the culprit's; the fix may be in another repository, so a cross-repository line keeps both. One
-- naming an incident is keyed by its repository and incident, else by culprit and fix, so a fix closing an incident
-- replaces the open report.
CREATE TABLE IF NOT EXISTS breakages (
	repository LowCardinality(String),
	culprit UInt32 COMMENT '0 for an incident whose culprit is not known yet.',
	culprit_merged Nullable(DateTime64(3, 'UTC')),
	culprit_tier LowCardinality(Nullable(String)),
	culprit_size LowCardinality(Nullable(String)),
	culprit_writers Array(Tuple(harness String, model String, effort String)),
	culprit_reviewers Array(Tuple(harness String, model String, effort String)),
	fix_repository LowCardinality(String) COMMENT 'The fix''s repository and number; 0 for an incident no fix has closed.',
	fix UInt32,
	incident String COMMENT 'Empty for a fix naming no incident.',
	found LowCardinality(Nullable(String)) COMMENT 'check, reviewer, queue, canary, person, or customer; null when the line does not say.',
	reviewer Nullable(String),
	severity LowCardinality(Nullable(String)),
	replaces_repository LowCardinality(Nullable(String)) COMMENT 'An earlier fix, closed unmerged, that this one redoes.',
	replaces Nullable(UInt32),
	at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, if(incident != '', incident, concat(fix_repository, '#', toString(fix), '<', toString(culprit))))
COMMENT 'Escaped bugs: culprit PR, fix PR (possibly another repository), and finder; read v_escaped_bugs';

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

-- Host resources, cache savings, and GitHub quota, as hosts push them.
-- One host's hourly resource rollup, with its gate runs and agent admission waits.
CREATE TABLE IF NOT EXISTS host_metrics (
	host LowCardinality(String),
	hour DateTime('UTC'),
	cores UInt16,
	memory_bytes UInt64,
	cpu_ms UInt64,
	memory_avg_bytes UInt64,
	memory_peak_bytes UInt64,
	psi_cpu_ms UInt64 COMMENT 'Pressure stall time (PSI `some`) in the hour.',
	psi_memory_ms UInt64,
	psi_io_ms UInt64,
	disk_read_bytes UInt64,
	disk_write_bytes UInt64,
	net_rx_bytes UInt64,
	net_tx_bytes UInt64,
	gate_runs UInt32,
	gate_queue_ms UInt64,
	gate_run_ms UInt64,
	admit_waits UInt32,
	admit_wait_ms UInt64,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (host, hour)
COMMENT 'Hourly host utilization, pressure, gate and admission waits; read v_host_health';

-- One host's hourly cache use and what it saved, by cache (such as `tasks`, `nix`, or `mbx`).
CREATE TABLE IF NOT EXISTS cache_savings (
	host LowCardinality(String),
	hour DateTime('UTC'),
	cache LowCardinality(String),
	hits UInt32,
	misses UInt32,
	saved_ms UInt64,
	bytes UInt64,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (host, hour, cache)
COMMENT 'Hourly cache hits and estimated savings per host';

-- One GitHub rate-limit sample (packages/core/src/core/quota.ts), for the person whose token the host used.
CREATE TABLE IF NOT EXISTS quota_samples (
	person LowCardinality(String),
	host LowCardinality(String),
	resource LowCardinality(String) COMMENT 'core or graphql.',
	at DateTime('UTC'),
	limit UInt32,
	used UInt32,
	reset DateTime('UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (person, host, resource, at)
COMMENT 'GitHub rate-limit samples by person, host, and resource';

-- The direct GitHub API attempts a host's quest made in one UTC clock hour.
CREATE TABLE IF NOT EXISTS quota_requests (
	person LowCardinality(String),
	host LowCardinality(String),
	hour DateTime('UTC'),
	requests UInt32,
	partial Bool COMMENT 'Whether the host started counting partway through the hour.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(hour)
ORDER BY (person, host, hour)
COMMENT 'Hourly GitHub request counts per host';

-- Versioned quest-tree and PR state. Each `main` push appends a full quest-tree snapshot, and each PR webhook appends
-- an event and replaces the PR's row, so history comes free and the current state is the latest version.
-- One snapshot of a repository's quest tree at a `main` commit, present even when the tree is empty, so the latest
-- snapshot is the one with the latest `pushed_at`.
CREATE TABLE IF NOT EXISTS quest_trees (
	repository LowCardinality(String),
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	quests UInt32,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository, pushed_at, commit)
COMMENT 'One row per quest-tree snapshot; its quests are in quest_snapshots';

-- One quest or epic in a snapshot.
CREATE TABLE IF NOT EXISTS quest_snapshots (
	repository LowCardinality(String),
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	path String COMMENT 'Its file, as `quest/m0/foo.md` or an epic''s `quest/m0/foo/README.md`.',
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	state LowCardinality(String) COMMENT 'ready, claimed, waiting, blocked, parked, or scheduled.',
	requires Array(String),
	waits Array(String),
	claimed Bool,
	claim_url Nullable(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository, pushed_at, commit, path)
COMMENT 'Quests at each main push; read v_quests, v_milestones, v_burndown';

-- The latest state of each PR, replaced by a newer GitHub `updated_at` (a redelivered older event never wins).
CREATE TABLE IF NOT EXISTS pulls (
	repository LowCardinality(String),
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_ref String,
	head_sha FixedString(40),
	base LowCardinality(String),
	author LowCardinality(String),
	quest Nullable(String) COMMENT 'The quest its head branch claims, and its `## Models` size.',
	size LowCardinality(Nullable(String)),
	waits Array(String) COMMENT 'Its body''s `## Waiting` items.',
	body String CODEC(ZSTD(3)),
	opened_at DateTime64(3, 'UTC'),
	merged_at Nullable(DateTime64(3, 'UTC')),
	closed_at Nullable(DateTime64(3, 'UTC')),
	updated_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository, number)
COMMENT 'Latest PR state from payload-only webhooks; read v_open_prs';

-- Each PR webhook delivery, keyed by GitHub's delivery ID so a redelivery replaces it.
CREATE TABLE IF NOT EXISTS pull_events (
	delivery String,
	repository LowCardinality(String),
	number UInt32,
	event LowCardinality(String) COMMENT 'The webhook event and action, such as `pull_request`/`closed` or `pull_request_review`/`submitted`.',
	action LowCardinality(String),
	actor LowCardinality(String),
	head_sha FixedString(40),
	review_state LowCardinality(String) DEFAULT '' COMMENT 'A review''s state (approved, changes_requested, commented); empty otherwise.',
	at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (repository, number, at, delivery)
COMMENT 'PR lifecycle and review events';

-- The read-only user `/api/query` connects as. Its settings are CONST, so no query can lift them; `final` applies
-- FINAL to every table it reads, so even a raw-table query sees one row per key. The server sets the user's password
-- after migrating; until then the hash matches no password. Each is replaced whole, so a rerun leaves exactly this.
CREATE SETTINGS PROFILE OR REPLACE quest_reader SETTINGS
	readonly = 1 CONST,
	max_execution_time = 10 CONST,
	max_memory_usage = 1000000000 CONST,
	max_result_rows = 100000 CONST,
	max_result_bytes = 67108864 CONST,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST;

CREATE ROLE OR REPLACE quest_reader;

GRANT SELECT ON quest.* TO quest_reader;

CREATE USER OR REPLACE quest_ro
	IDENTIFIED WITH sha256_hash BY '0000000000000000000000000000000000000000000000000000000000000000'
	DEFAULT DATABASE quest
	SETTINGS PROFILE quest_reader;

GRANT quest_reader TO quest_ro;

ALTER USER quest_ro DEFAULT ROLE quest_reader;

-- Applied migrations never change, so this extends 0005's tables and redefines 0006's v_quests for webhook-fed state:
-- live claims from PRs and upstream quest branches overlay each snapshot, and a schedule clears without a new push.
ALTER TABLE quest_snapshots
	ADD COLUMN IF NOT EXISTS scheduled_until Nullable(Date) COMMENT 'Latest Scheduled date across the quest and its epics.' AFTER state,
	ADD COLUMN IF NOT EXISTS state_after_schedule LowCardinality(String) COMMENT 'parked, blocked, waiting, or ready once scheduled_until passes.' AFTER scheduled_until;

ALTER TABLE pulls ADD COLUMN IF NOT EXISTS head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.' AFTER draft;

-- Serialized observations of upstream quest refs. Preserve the deleted tip for reconciliation of delayed pushes.
CREATE TABLE IF NOT EXISTS claim_branches (
	repository LowCardinality(String),
	head_ref String,
	head_sha FixedString(40),
	deleted Bool,
	version UInt64,
	delivery String,
	observed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version)
ORDER BY (repository, head_ref)
COMMENT 'Current upstream quest branch tips and deletion tombstones';

-- Only the authenticated queue daemon can publish landing evidence. Its candidate is the tested PR head.
CREATE TABLE IF NOT EXISTS queue_landings (
	repository LowCardinality(String),
	base String,
	number UInt32,
	candidate FixedString(40),
	at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository, base, number, candidate)
COMMENT 'Trusted queue landings by base repository, PR and tested head';

-- Who posted each review round and its forge-issued order, and one effective outcome per posted finding: an explicit
-- verdict (fixed, refuted, deferred) outranks a supersession whichever arrives, replays, or merges first, and a finding
-- with neither is superseded when a post says so or the same person's newer ordered session holds its seat on the PR.

-- Each order a reviewing run gave one of its rounds, with the GitHub user ID of who posted it, as both the Worker's posts
-- and an ingest token name them; an acceptance gives none. A round keeps its first (lowest) order, so a repeat or replay
-- of it later never moves it.
CREATE TABLE IF NOT EXISTS review_round_orders (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	seat LowCardinality(String),
	github_id UInt64,
	review_order UInt64 COMMENT 'The id of the quest review status the run set before posting.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, github_id, review_order)
COMMENT 'Forge-issued orders of posted review rounds; v_finding_outcomes reads each round''s first';

-- What replaced a posted finding: a later round carried it, a new session dropped it, or the Worker found a newer
-- session in its seat. Kept apart from finding_outcomes, whose verdicts it never replaces however rows merge.
CREATE TABLE IF NOT EXISTS finding_supersessions (
	repository LowCardinality(String),
	number UInt32,
	harness LowCardinality(String),
	session String,
	round UInt16,
	finding UInt16,
	reason String,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, finding)
COMMENT 'Superseded posted findings, keyed like review_findings; v_finding_outcomes ranks verdicts above them';

-- Refresh failures retain the last successful snapshot.
GRANT SELECT(database, view, exception) ON system.view_refreshes TO quest_reader;

-- GitHub's `updated_at` has whole-second precision, so a delayed open snapshot can share a merge's `updated_at` and
-- replace the merged row. Rebuild `pulls` in place, versioned by `rank`, which breaks that tie toward the merged row
-- and keeps `updated_at` exact. A closed row gets no tie-break, so a reopen within its close's second still wins; the
-- views below cover a queue landing GitHub reports as closed. Views read `pulls` by name, so none needs redefining,
-- and a rerun rebuilds the same table. The rebuild copies a snapshot, so it runs at server start before webhooks are
-- served; don't run `quest sync-tree` or a backfill during the deploy.
CREATE OR REPLACE TABLE pulls (
	repository LowCardinality(String),
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.',
	head_ref String,
	head_sha FixedString(40),
	base LowCardinality(String),
	author LowCardinality(String),
	quest Nullable(String) COMMENT 'The quest its head branch claims, and its `## Models` size.',
	size LowCardinality(Nullable(String)),
	waits Array(String) COMMENT 'Its body''s `## Waiting` items.',
	body String CODEC(ZSTD(3)),
	opened_at DateTime64(3, 'UTC'),
	merged_at Nullable(DateTime64(3, 'UTC')),
	closed_at Nullable(DateTime64(3, 'UTC')),
	updated_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
	rank UInt64 MATERIALIZED toUInt64(toUnixTimestamp64Milli(updated_at)) * 2 + (state = 'merged')
		COMMENT 'The row''s version: its updated_at, then a merged row above an open or closed one from that instant.'
) ENGINE = ReplacingMergeTree(rank)
ORDER BY (repository, number)
COMMENT 'Latest PR state from payload-only webhooks; read v_open_prs'
AS SELECT repository, number, title, state, draft, head_repository, head_ref, head_sha, base, author, quest, size, waits,
	body, opened_at, merged_at, closed_at, updated_at, ingested_at
FROM pulls;

-- Breakages as one row per report, so no report overwrites another's and the effective row is the same in any delivery
-- order: v_breakages folds each incident's reports by field, and the views that read the old one-row-per-key table read
-- it instead.

-- Each report of what a merged PR broke: a merged fix's own `## Caused by` line (sender 0), or a host's post of a fix or
-- an incident a deploy or alert reported. `repository` is the culprit's (or the incident's); the fix may be in another.
-- A report replaces only its own copy: the same sender's report of the same incident, fix and culprit at the same time,
-- as a redelivery or a retried post sends it.
CREATE TABLE IF NOT EXISTS breakage_reports (
	repository LowCardinality(String),
	incident String COMMENT 'Empty for a report naming no incident.',
	sender UInt64 COMMENT 'The posting host''s GitHub user ID; 0 for a merged fix''s own `## Caused by` line, which outranks any host''s.',
	fix_repository LowCardinality(String) COMMENT 'The fix''s repository and number; 0 for an incident no fix has closed.',
	fix UInt32,
	culprit UInt32 COMMENT '0 for an incident whose culprit is not known yet.',
	culprit_merged Nullable(DateTime64(3, 'UTC')),
	culprit_tier LowCardinality(Nullable(String)),
	culprit_size LowCardinality(Nullable(String)),
	culprit_writers Array(Tuple(harness String, model String, effort String)),
	culprit_reviewers Array(Tuple(harness String, model String, effort String)),
	found LowCardinality(Nullable(String)) COMMENT 'check, reviewer, queue, canary, person, or customer; null when the report does not say.',
	reviewer Nullable(String),
	severity LowCardinality(Nullable(String)),
	replaces_repository LowCardinality(Nullable(String)) COMMENT 'An earlier fix, closed unmerged, that this one redoes.',
	replaces Nullable(UInt32),
	at DateTime64(3, 'UTC') COMMENT 'When the report observed the breakage: the fix PR''s opening for a merged fix''s line.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, incident, sender, fix_repository, fix, culprit, at)
COMMENT 'Each sender''s reports of escaped bugs; read v_breakages, one row per breakage';

-- The dashboard aggregates that read breakages, recreated over v_breakages.
DROP VIEW IF EXISTS ui_merges;

DROP VIEW IF EXISTS ui_culprits;

-- The one-row-per-key table its readers left. Pre-production, so its rows are not carried over: the import refills them.
DROP TABLE IF EXISTS breakages;

-- Collapse repeated lookups into hourly counters. No per-lookup identifiers or cache keys are stored.
CREATE TABLE IF NOT EXISTS task_cache_events (
	hour DateTime('UTC'),
	repository LowCardinality(String),
	task LowCardinality(String),
	authenticated Bool,
	requests UInt64,
	lookups UInt64,
	hits UInt64,
	saved_seconds Float64
) ENGINE = SummingMergeTree
PARTITION BY toYYYYMM(hour)
-- Index pairs for attribution using authenticated lookups and confirmed hits.
ORDER BY (repository, task, authenticated, hour)
TTL hour + INTERVAL 31 DAY;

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

-- Derive durations at ingestion with the same interval arithmetic as quest usage. Existing rows have no turn or
-- CPU measurements in this column and contribute their recorded span as unknown until imported or resent.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS timing Tuple(
	active_ms Nullable(UInt64), wait_ms Nullable(UInt64), unknown_ms UInt64, cpu_ms Nullable(Float64),
	waits_by_kind_ms Map(String, UInt64)
) DEFAULT (NULL, NULL, duration_ms, NULL, map());

-- A selected PR shows its lifetime breakages. Keep the activity-window subsets for the aggregate panels.
DROP VIEW IF EXISTS ui_bugs;

-- Repository identity: breakages, spend and landings join by GitHub repository ID, resolved from the names signed
-- evidence shows each ID went by, so a rename keeps a repository's history and a reused name never moves it. Only
-- repositories the App holds under an internal owner are admitted to breakages.

-- Each piece of signed evidence that a repository ID went by a name at an instant.
CREATE TABLE IF NOT EXISTS repository_names (
	repository_id UInt64,
	name LowCardinality(String) COMMENT 'Lowercase owner/repo.',
	at DateTime64(3, 'UTC') COMMENT 'When the evidence shows the repository held the name.',
	source LowCardinality(String) COMMENT 'The evidence: the signed webhook event that carried it, `seed` for the App''s own listing, or `import` for the legacy store.',
	created_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When the repository was created, if the evidence says; it held no name before.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (name, at, repository_id, source)
COMMENT 'Which repository ID went by which name when; read v_repository_aliases';

-- The latest signed addition or removal of each repository on each App installation.
CREATE TABLE IF NOT EXISTS app_repositories (
	repository_id UInt64,
	installation UInt64,
	admitted Bool COMMENT 'Installed on this installation, whose account is an internal owner.',
	at DateTime64(3, 'UTC') COMMENT 'When the server observed it.'
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, installation)
COMMENT 'The Kixel Quest App''s repositories per installation; a repository is admitted while any installation admits it';

-- What a report's names resolved to when it was written; 0 resolves the name from repository_names at `named_at`.
ALTER TABLE breakage_reports
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The culprit''s repository ID when the report''s evidence carried it; 0 resolves `repository` by name.' AFTER repository,
	ADD COLUMN IF NOT EXISTS fix_repository_id UInt64 DEFAULT 0 COMMENT 'The signed delivery''s repository ID for a merged fix''s line; 0 resolves `fix_repository` by name.' AFTER fix_repository,
	ADD COLUMN IF NOT EXISTS replaces_repository_id UInt64 DEFAULT 0 COMMENT '0 resolves `replaces_repository` by name.' AFTER replaces_repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT at COMMENT 'When the report named its repositories: a merged fix''s merge, else when it observed the breakage.' AFTER at;

-- The webhook- and queue-fed state, rebuilt keyed by repository ID, which every writer now carries, so a rename keeps a
-- repository's PRs, quest branches, trees and landings as one and a name another repository takes never merges them. A
-- row with ID 0, which no writer leaves, keys by its name. Each column is added first, so a rerun rebuilds from the
-- rebuilt table. As with 0012, a rebuild copies a snapshot, so it runs at server start before webhooks are served.
-- No store held this state before 0017 (the server had not been deployed, and the import writes IDs), so one that
-- holds any without its ID is refused rather than split between ID-keyed and name-keyed rows.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository,
	ADD COLUMN IF NOT EXISTS head_repository_id UInt64 DEFAULT 0 AFTER head_repository;

SELECT throwIf(countIf(repository_id = 0) > 0, 'pulls holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM pulls FORMAT Null;

CREATE OR REPLACE TABLE pulls (
	repository LowCardinality(String) COMMENT 'The repository''s name when the row was written, lowercase; read v_pulls for its current one.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.',
	head_repository_id UInt64 DEFAULT 0 COMMENT 'The head branch''s repository''s GitHub ID; 0 when unknown.',
	head_ref String,
	head_sha FixedString(40),
	base LowCardinality(String),
	author LowCardinality(String),
	quest Nullable(String) COMMENT 'The quest its head branch claims, and its `## Models` size.',
	size LowCardinality(Nullable(String)),
	waits Array(String) COMMENT 'Its body''s `## Waiting` items.',
	body String CODEC(ZSTD(3)),
	opened_at DateTime64(3, 'UTC'),
	merged_at Nullable(DateTime64(3, 'UTC')),
	closed_at Nullable(DateTime64(3, 'UTC')),
	updated_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
	rank UInt64 MATERIALIZED toUInt64(toUnixTimestamp64Milli(updated_at)) * 2 + (state = 'merged')
		COMMENT 'The row''s version: its updated_at, then a merged row above an open or closed one from that instant.'
) ENGINE = ReplacingMergeTree(rank)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), number)
COMMENT 'Latest PR state from payload-only webhooks, by repository ID; read v_pulls'
AS SELECT repository, repository_id, number, title, state, draft, head_repository, head_repository_id, head_ref, head_sha,
	base, author, quest, size, waits, body, opened_at, merged_at, closed_at, updated_at, ingested_at
FROM pulls;

ALTER TABLE claim_branches ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;

SELECT throwIf(countIf(repository_id = 0) > 0, 'claim_branches holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM claim_branches FORMAT Null;

CREATE OR REPLACE TABLE claim_branches (
	repository LowCardinality(String) COMMENT 'The repository''s name when observed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	head_ref String,
	head_sha FixedString(40),
	deleted Bool,
	version UInt64,
	delivery String,
	observed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), head_ref)
COMMENT 'Current upstream quest branch tips and deletion tombstones, by repository ID'
AS SELECT repository, repository_id, head_ref, head_sha, deleted, version, delivery, observed_at FROM claim_branches;

ALTER TABLE quest_trees ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;

SELECT throwIf(countIf(repository_id = 0) > 0, 'quest_trees holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM quest_trees FORMAT Null;

CREATE OR REPLACE TABLE quest_trees (
	repository LowCardinality(String) COMMENT 'The repository''s name when pushed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	quests UInt32,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), pushed_at, commit)
COMMENT 'One row per quest-tree snapshot, by repository ID; its quests are in quest_snapshots'
AS SELECT repository, repository_id, commit, pushed_at, quests, ingested_at FROM quest_trees;

ALTER TABLE quest_snapshots ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;

SELECT throwIf(countIf(repository_id = 0) > 0, 'quest_snapshots holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM quest_snapshots FORMAT Null;

CREATE OR REPLACE TABLE quest_snapshots (
	repository LowCardinality(String) COMMENT 'The repository''s name when pushed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	path String COMMENT 'Its file, as `quest/m0/foo.md` or an epic''s `quest/m0/foo/README.md`.',
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	state LowCardinality(String) COMMENT 'ready, claimed, waiting, blocked, parked, or scheduled.',
	scheduled_until Nullable(Date) COMMENT 'Latest Scheduled date across the quest and its epics.',
	state_after_schedule LowCardinality(String) COMMENT 'parked, blocked, waiting, or ready once scheduled_until passes.',
	requires Array(String),
	waits Array(String),
	claimed Bool,
	claim_url Nullable(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), pushed_at, commit, path)
COMMENT 'Quests at each main push, by repository ID; read v_quests, v_milestones, v_burndown'
AS SELECT repository, repository_id, commit, pushed_at, path, milestone, title, size, kind, state, scheduled_until,
	state_after_schedule, requires, waits, claimed, claim_url, ingested_at
FROM quest_snapshots;

ALTER TABLE queue_landings ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;

SELECT throwIf(countIf(repository_id = 0) > 0, 'queue_landings holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM queue_landings FORMAT Null;

CREATE OR REPLACE TABLE queue_landings (
	repository LowCardinality(String) COMMENT 'The base repository''s name when landed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The base repository''s GitHub ID.',
	base String,
	number UInt32,
	candidate FixedString(40),
	at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), base, number, candidate)
COMMENT 'Trusted queue landings by base repository ID, PR and tested head'
AS SELECT repository, repository_id, base, number, candidate, at FROM queue_landings;

ALTER TABLE queue_events
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The base repository''s GitHub ID, as the daemon resolved it.' AFTER repository;

-- How a session's or review's repository name resolves: by the ID its sender carried, else as of when it was read. A
-- row imported before this, stamped a century back (backfill.ts's HISTORY), defaults to its entry's own time.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID as the sender resolved its name; 0 resolves `repository` as of `named_at`.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'When `repository` was read: its post, or an imported entry''s.' AFTER repository_id;

ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID when the post''s evidence carried it; 0 resolves `repository` as of `named_at`.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'When `repository` was read: its post, or an imported entry''s.' AFTER repository_id;

ALTER TABLE review_rounds
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'As review_runs.repository_id.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'As review_runs.named_at.' AFTER repository_id;

ALTER TABLE finding_outcomes
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'As review_runs.repository_id, for an outcome naming its post''s repository; 0 otherwise.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'As review_runs.named_at.' AFTER repository_id;

-- 0011's queue transitions by the repository ID their post carried, else their name's as of the transition, under its
-- shown name, so a rename inside a window keeps its history and a reused name never takes it. An ID no evidence names,
-- as a deleted repository's or one posting before the App is configured may be, always shows its posted name marked
-- with its ID: the /ops panels filter and group by this label, so two such IDs posting one name must never share it.
DROP VIEW IF EXISTS ui_queue;

-- 0011's reviewer costs, with rounds, their outcomes and their reviewing sub-agents matched by repository ID, so an
-- outcome or sub-agent sent after a rename still counts for its round, under the repository's shown name. A round
-- reposted under a later name counts once, as does an outcome; a copy on another repository's PR keeps its own.
DROP VIEW IF EXISTS ui_reviewers;

-- The dashboard aggregates that compare breakages with landings, recreated to match them by repository ID.
DROP VIEW IF EXISTS ui_merges;

DROP VIEW IF EXISTS ui_culprits;

DROP VIEW IF EXISTS ui_bugs;

DROP VIEW IF EXISTS ui_quest_cost;

-- The dashboard views holding PR and quest links, recreated so a repository name marked with its ID, which no GitHub
-- URL can hold, has no link.
DROP VIEW IF EXISTS ui_quests;

DROP VIEW IF EXISTS ui_open_prs;

DROP VIEW IF EXISTS ui_pr_cost;

DROP VIEW IF EXISTS ui_pr_benchmark;

DROP VIEW IF EXISTS ui_pr_review_rounds;

-- The /ops session rollups key repositories by ID, as ui_queue does, so the panels group and filter by it and show the
-- name only as text. A session without an ID resolves its name as of `named_at`; one that stays unresolved keys by ID 0
-- and its name. An ID's label is its shown name, else the latest name its sessions gave, marked with its ID.
DROP VIEW IF EXISTS ui_shell_exits;

-- Standard API list-price deltas as 0015's ui_prompt_cache.
DROP VIEW IF EXISTS ui_prompt_cache;

-- The version of the `quest` whose rules each session ran under, as decisions and review runs already carry it, so
-- cost and routing can be compared across releases. A row stored before senders sent it reads `unknown`, as a
-- session whose stop recorded none does.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS rules_version LowCardinality(String) DEFAULT 'unknown' COMMENT 'The `quest` version whose rules it ran under, as its stop hook queued it; `unknown` when none did.' AFTER cohort;

-- Append decisions separately from reports so replaying the raw log cannot overwrite them.
-- A decision carries its original key, replacement and the bare pairs owned by either incident it supersedes.
CREATE TABLE IF NOT EXISTS breakage_overrides (
	request FixedString(64),
	reason Nullable(String),
	written_at DateTime64(9, 'UTC') DEFAULT now64(9),
	source Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32),
	destination Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32),
	source_pair Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32),
	destination_pair Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32),
	removed Bool,
	repository_id UInt64,
	incident String,
	culprit UInt32,
	fix_repository_id UInt64,
	fix UInt32,
	culprit_merged Nullable(DateTime64(3, 'UTC')),
	culprit_tier LowCardinality(Nullable(String)),
	culprit_size LowCardinality(Nullable(String)),
	culprit_writers Array(Tuple(harness String, model String, effort String)),
	culprit_reviewers Array(Tuple(harness String, model String, effort String)),
	found LowCardinality(Nullable(String)),
	reviewer Nullable(String),
	severity LowCardinality(Nullable(String)),
	replaces_repository_id UInt64,
	replaces Nullable(UInt32),
	at DateTime64(3, 'UTC')
) ENGINE = MergeTree
ORDER BY (source, written_at, request)
COMMENT 'Maintainer corrections and tombstones from the local admin command';

-- No sender posts a run's `escalation`, whose level-escalation experiment never ran, so its columns go.
ALTER TABLE review_runs
	DROP COLUMN IF EXISTS escalation_cohort,
	DROP COLUMN IF EXISTS escalation_arm,
	DROP COLUMN IF EXISTS escalation_start,
	DROP COLUMN IF EXISTS escalation_level;

ALTER TABLE review_runs
	COMMENT COLUMN IF EXISTS disputes 'The run''s disputes as sent, as JSON: each finding the writer or a peer seat''s cross-check refuted, and any tiebreaker ruling.';

-- What GitHub answered for a merged fix's culprit that ClickHouse holds no merged PR row of, such as one merged before
-- the App was installed: the server reads each once, outside the fix's delivery, so its breakage keeps the culprit's
-- merge time, tier and size.
CREATE TABLE IF NOT EXISTS culprit_pulls (
	repository_id UInt64,
	number UInt32,
	missing Bool COMMENT 'GitHub answered 404: the link names no PR, so its breakages are left out.',
	merged_at Nullable(DateTime64(3, 'UTC')),
	tier LowCardinality(Nullable(String)) COMMENT 'Its `## Review` record''s risk tier.',
	size LowCardinality(Nullable(String)) COMMENT 'Its `## Models` size.',
	read_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(read_at)
ORDER BY (repository_id, number)
COMMENT 'Culprit PRs read from GitHub because no merged pulls row held them; read by v_folded_breakages';

-- The dashboard reads its ui_* aggregates on demand through plain views, which the server caches briefly per query,
-- instead of refreshable materialized views that rebuilt every minute whether or not anyone looked. ui_hosts, which
-- ui_host_overview superseded, and ui_caches, which no page shows, go.
DROP VIEW IF EXISTS ui_hosts;

DROP VIEW IF EXISTS ui_caches;

-- Nothing reads refresh status any more.
REVOKE SELECT(database, view, exception) ON system.view_refreshes FROM quest_reader;

-- The dashboard now reads the views' joins as quest_ro, under its memory bound. A parallel hash join allocates per
-- thread, which runs these past the bound even on an empty store, and a read-only user cannot change it per query or
-- view; one hash table per join stays well within. Altered in place, as the user names this profile; otherwise as
-- 0007_readonly.sql.
ALTER SETTINGS PROFILE IF EXISTS quest_reader SETTINGS
	readonly = 1 CONST,
	max_execution_time = 10 CONST,
	max_memory_usage = 1000000000 CONST,
	max_result_rows = 100000 CONST,
	max_result_bytes = 67108864 CONST,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST,
	join_algorithm = 'hash' CONST;

-- Session spend per window, day, and every spend dimension. A session's model and effort spend come from its recorded
-- per-model costs, and any cost they leave unexplained counts under an unknown model. Each part keeps whether its cost
-- is a lower bound. The unknown part carries any incompleteness that no recorded model explains. Scale costs that
-- exceed the session total proportionally, as in the spend trends.
-- Sessions are counted as states, so a dimension's bucket counts each session in it once.
DROP VIEW IF EXISTS ui_spend;

-- Benchmark samples in each window, with their change from the series' previous sample, which may precede it. Each
-- job is its own series, since jobs of one run, such as one per platform, measure different machines.
DROP VIEW IF EXISTS ui_benchmarks;

-- JUnit executions and flakes per window and test.
DROP VIEW IF EXISTS ui_flakes;

DROP VIEW IF EXISTS ui_quota;

-- Each milestone's open quests per day in each window.
DROP VIEW IF EXISTS ui_burndown;

-- Current milestone progress.
DROP VIEW IF EXISTS ui_milestones;

-- Lifetime cost and quality by (size, role, model, effort).
DROP VIEW IF EXISTS ui_models;

-- Preserve UTC days inside the dashboard's hour-aligned reporting windows.
DROP VIEW IF EXISTS ui_task_cache;

DROP VIEW IF EXISTS ui_host_saturation;

DROP VIEW IF EXISTS ui_host_overview;

DROP VIEW IF EXISTS ui_host_workloads;

DROP VIEW IF EXISTS ui_host_commands;

DROP VIEW IF EXISTS ui_host_waits;

DROP VIEW IF EXISTS ui_shell_cpu;

DROP VIEW IF EXISTS ui_host_cache_estimates;

DROP VIEW IF EXISTS ui_host_cache_counts;

DROP VIEW IF EXISTS ui_queue;

DROP VIEW IF EXISTS ui_reviewers;

-- Landed PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
DROP VIEW IF EXISTS ui_merges;

-- PRs landed in each window by writer model and review tier, and how many a breakage names as its culprit. Writers are
-- the implementing and iterating sessions. Only a review naming the landed head can establish its tier.
DROP VIEW IF EXISTS ui_culprits;

-- Escaped bugs per window (0 is lifetime), as 0016 defined them, with the culprit's landing matched by repository ID.
DROP VIEW IF EXISTS ui_bugs;

-- Lifetime cost per quest, as 0011 defined it, with sessions matched to PRs and their cost by repository ID.
DROP VIEW IF EXISTS ui_quest_cost;

DROP VIEW IF EXISTS ui_quests;

DROP VIEW IF EXISTS ui_open_prs;

DROP VIEW IF EXISTS ui_pr_cost;

DROP VIEW IF EXISTS ui_pr_benchmark;

DROP VIEW IF EXISTS ui_pr_review_rounds;

DROP VIEW IF EXISTS ui_shell_exits;

DROP VIEW IF EXISTS ui_prompt_cache;

-- 0023's ui_quest_cost, reading v_pr_cost once: a PR whose own row names a quest charges it, and sessions on a PR
-- naming none charge their quests, with its fix spend as before. The two sides share no key, so one full join serves
-- both, and an unmatched side keeps its LEFT JOIN defaults.
DROP VIEW IF EXISTS ui_quest_cost;

-- `quest review --carry` posts a run with no rounds whose head carries an earlier reviewed head's pass, so trivial edits
-- after a pass are told apart from reviewed heads.
ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS carried_from Nullable(FixedString(40)) COMMENT 'The reviewed head whose pass a `quest review --carry` run carries to this head; null for a reviewed run.' AFTER disputes,
	ADD COLUMN IF NOT EXISTS carry_reason Nullable(String) COMMENT 'Why the writer found the edits since carried_from too trivial to review again; null for a reviewed run.' AFTER carried_from;

-- the views call now64(), which the cache would otherwise refuse, and Grafana's editor reads the system tables, which
-- it would otherwise refuse to cache. The server sets the user's password after migrating; until then the hash matches
-- no password. Each is replaced whole, so a rerun leaves exactly this.
CREATE SETTINGS PROFILE OR REPLACE quest_grafana SETTINGS
	readonly = 2 CONST,
	max_execution_time = 10 MIN 1 MAX 10,
	max_memory_usage = 1000000000 MIN 1 MAX 1000000000,
	join_algorithm = 'hash' CONST,
	max_result_rows = 100000 MIN 1 MAX 100000,
	max_result_bytes = 67108864 MIN 1 MAX 67108864,
	result_overflow_mode = 'throw' CONST,
	final = 1 CONST,
	use_query_cache = 1,
	query_cache_ttl = 60,
	query_cache_nondeterministic_function_handling = 'save',
	query_cache_system_table_handling = 'ignore';

CREATE USER OR REPLACE quest_grafana
	IDENTIFIED WITH sha256_hash BY '0000000000000000000000000000000000000000000000000000000000000000'
	DEFAULT DATABASE quest
	SETTINGS PROFILE quest_grafana;

GRANT quest_reader TO quest_grafana;

ALTER USER quest_grafana DEFAULT ROLE quest_reader;

-- A task unit's input digest, whether it passed, and when it was looked up and finished, so cross-host repeats of a
-- passed digest can be counted. Additive: a server without them keeps inserting, and older rows read NULL.
ALTER TABLE cache_savings
	ADD COLUMN IF NOT EXISTS digest Nullable(String) COMMENT 'The task cache key a hit was read by or a run''s pass is or would be cached under; null for none.',
	ADD COLUMN IF NOT EXISTS passed Nullable(Bool) COMMENT 'Whether a unit that ran passed; null for a hit, a skip, or a row from before senders posted it.',
	ADD COLUMN IF NOT EXISTS looked_up_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When quest test looked the unit''s digest up, hit or miss; null when it looked nothing up.',
	ADD COLUMN IF NOT EXISTS finished_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When the batch of a unit that ran ended, the earliest its pass could serve another host.';

-- `## Parked` is gone: drop the parked state from v_quests, the parked column from v_milestones, and its mentions in column comments.
ALTER TABLE quest_snapshots
	COMMENT COLUMN IF EXISTS state 'ready, claimed, waiting, blocked, or scheduled.',
	COMMENT COLUMN IF EXISTS state_after_schedule 'blocked, waiting, or ready once scheduled_until passes.';

-- A `quest break` session's outcome, so the adversarial breaker pilot's readout counts reproduced defects per PR. A row
-- stored before senders sent it, and any session but a `breaking` one, reads null.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS breaker_verdict LowCardinality(Nullable(String)) COMMENT 'A `breaking` session''s outcome: `reproduced`, `clean`, or `outage`; null for any other role or one that ended without one.' AFTER rules_version;

-- Session transcripts an opted-in host uploads (packages/core/src/core/transcript.ts), one row per line. The key names
-- the line by its file and byte offset, so a retried or overlapping chunk replaces its own rows. It holds no time, so
-- the table takes no partition, as 0001 sets out, and a retry never lands in another partition than what it replaces.
-- The key's order is the read path: a session's files, each line in file order, so `/api/query` pages one session
-- within quest_reader's limits, and a search names its repository and sessions to read only their granules.
CREATE TABLE IF NOT EXISTS transcripts (
	repository_id UInt64 COMMENT 'The repository''s GitHub ID, which outlives renames; v_repository_aliases names it.',
	harness LowCardinality(String) COMMENT 'The CLI that ran the session; join sessions on (harness, session), a Claude sub-agent''s record on (harness, parent), since its file sits under its parent''s session.',
	session String COMMENT 'The harness''s session ID.',
	file String COMMENT 'The transcript file''s name, never its local path: the session''s own file and each sub-agent''s.',
	byte_offset UInt64 COMMENT 'Where the line starts in its file, in bytes; reading a file''s lines in this order reproduces it.',
	line String COMMENT 'The line as the harness wrote it, without its newline.' CODEC(ZSTD(3)),
	host LowCardinality(String) COMMENT 'The host that uploaded it, as its ingest token names it.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, harness, session, file, byte_offset)
COMMENT 'One uploaded session transcript line per row. Every quest_ro token (and Grafana) reads it, and rows never expire. A whole session can exceed a query''s limits: page it by (file, byte_offset), such as WHERE repository_id = ? AND harness = ? AND session = ? AND (file, byte_offset) > (?, ?) ORDER BY file, byte_offset LIMIT 500 (fewer where lines run large), and bound a search by repository_id and session';

-- A gate run's admission wait split by reason, as the sender's `waited` object gives it (packages/core/src/core/
-- host-metrics.ts). A row from a sender that predates it reads null.
ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_load_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission on CPU load; null where the sender sent no split.' AFTER wait_reason;

ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_memory_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission on memory; null where the sender sent no split.' AFTER waited_load_ms;

ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS waited_queue_ms Nullable(UInt64) COMMENT 'Milliseconds it waited for admission behind other callers, finish-first and priority yields included; null where the sender sent no split.' AFTER waited_memory_ms;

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

-- The dashboard uses the same bounded reader as the CLI.
DROP USER IF EXISTS quest_grafana;

DROP SETTINGS PROFILE IF EXISTS quest_grafana;

ALTER TABLE app_repositories ADD COLUMN IF NOT EXISTS archived Bool DEFAULT false;

-- A completed listing, even one with no issues, establishes coverage. A newer
-- webhook wins over a listing still in flight. Renames never change the key.
CREATE TABLE IF NOT EXISTS issue_seeds (
	repository_id UInt64,
	began DateTime64(3, 'UTC'),
	issues Array(Tuple(number UInt32, title String, labels Array(String)))
) ENGINE = ReplacingMergeTree(began)
ORDER BY repository_id;

CREATE TABLE IF NOT EXISTS issue_updates (
	repository_id UInt64,
	number UInt32,
	title String,
	labels Array(String),
	open Bool,
	updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository_id, number);

-- The questions a session batched into one prompt (`DecisionRecord.dialogId`), null where its sender sent none, as
-- every sender before it did.
ALTER TABLE decisions ADD COLUMN IF NOT EXISTS dialog_id Nullable(String) COMMENT 'The prompt that batched this question with others; null where the sender sent none.' AFTER answer_ms;

CREATE TABLE IF NOT EXISTS releases (
	repository String,
	repository_id UInt64,
	tag String,
	target_commitish String,
	commit_sha String,
	prerelease Bool,
	published_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, tag);

CREATE TABLE IF NOT EXISTS repo_pin_snapshots (
	repository String,
	repository_id UInt64,
	commit_sha String,
	pushed_at DateTime64(3, 'UTC'),
	pins UInt32,
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, commit_sha);

CREATE TABLE IF NOT EXISTS repo_pins (
	repository String,
	repository_id UInt64,
	commit_sha String,
	pushed_at DateTime64(3, 'UTC'),
	input_name String,
	upstream_repository String,
	locked_rev String,
	locked_ref String,
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, commit_sha, input_name);

-- Subscription quota snapshots (packages/core/src/core/subscription-quota.ts), posted every five minutes by each host
-- that reads a seat. A seat is `(provider, account)`; person and host name only who sampled it, so two hosts observing
-- one seat add two rows. A retry replaces its own row, but views never wait for merges: they collapse retries and
-- same-instant observations themselves.
CREATE TABLE IF NOT EXISTS subscription_quota_samples (
	person LowCardinality(String),
	host LowCardinality(String),
	provider LowCardinality(String) COMMENT 'codex, claude, or antigravity: who bills the seat.',
	pool LowCardinality(String) COMMENT 'codex, claude, gemini, or antigravity_claude_gpt: the quota the window limits.',
	account String COMMENT 'Opaque seat label, stable across hosts.',
	window LowCardinality(String) COMMENT 'five_hour, seven_day, or fable (a weekly sub-window scoped to one model family).',
	at DateTime64(3, 'UTC'),
	used_percent Float64,
	resets_at Nullable(DateTime64(3, 'UTC')),
	monthly_usd Nullable(Float64) COMMENT 'The seat''s monthly price when sampled; null where the sender has none.',
	share_of_weekly Nullable(Float64),
	grant Nullable(String) COMMENT 'A reset grant claimed with this reading.',
	grant_result Nullable(String),
	grant_at Nullable(DateTime64(3, 'UTC')),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (provider, account, pool, window, at, host, person)
COMMENT 'Subscription quota readings by seat, pool, window, and sampling host';

-- Per-stream freshness separates when a source observed its data from when the server received it, so a delayed or
-- replayed upload of old data never revives a stale stream. Host freshness moves from `host_metrics`, which senders no
-- longer post, to gate runs and cache savings.

-- Queue snapshots and gate runs had no arrival time. Existing rows take their observation time, written into every
-- part before the default changes (last, so a rerun after a failed view never stamps them now), since a part missing
-- the column would otherwise read the current default.
ALTER TABLE queue_snapshots ADD COLUMN IF NOT EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT at
	COMMENT 'When the server received the poll; `at` is when the land daemon took it.';

ALTER TABLE queue_snapshots MATERIALIZE COLUMN ingested_at SETTINGS mutations_sync = 2;

ALTER TABLE host_gate_runs ADD COLUMN IF NOT EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT end
	COMMENT 'When the server received the run; `end` is when it finished on the host.';

ALTER TABLE host_gate_runs MATERIALIZE COLUMN ingested_at SETTINGS mutations_sync = 2;

-- New rows take their arrival time.
ALTER TABLE queue_snapshots MODIFY COLUMN IF EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
	COMMENT 'When the server received the poll; `at` is when the land daemon took it.';

ALTER TABLE host_gate_runs MODIFY COLUMN IF EXISTS ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
	COMMENT 'When the server received the run; `end` is when it finished on the host.';

-- The CLI stopped sampling shell calls, so the Shell CPU and Shell exits views read only history, and
-- ui_shell_cpu fails on ClickHouse 26.8 (AMBIGUOUS_COLUMN_NAME). sessions.shell_groups stays for the wire's `shell` field.
DROP VIEW IF EXISTS ui_shell_cpu;

DROP VIEW IF EXISTS ui_shell_exits;

DROP VIEW IF EXISTS v_shell_cpu;

DROP VIEW IF EXISTS v_shell_groups;

DROP VIEW IF EXISTS ui_reviewers;

-- Protocol timestamps are Unix milliseconds. A replay must not refresh the first receipt.
CREATE TABLE IF NOT EXISTS host_snapshots (
	host String,
	started_at Int64,
	incarnation String,
	sample UInt64,
	captured_at Int64,
	received_at Int64,
	cadence_ms UInt32,
	kind LowCardinality(String),
	id String,
	status LowCardinality(String),
	observed_at Nullable(Int64),
	epoch String COMMENT 'Empty for sources without counters or observations',
	state Nullable(String),
	metrics Array(Tuple(name String, unit String, counter Bool, value Float64)),
	receipt_version UInt64 MATERIALIZED bitNot(toUInt64(received_at))
) ENGINE = ReplacingMergeTree(receipt_version)
ORDER BY (host, started_at, incarnation, sample, kind, id)
COMMENT 'Private host snapshot source status, including errors and unavailable sources. All timestamps in Unix ms';

-- An error can be the first delivery of an observation, or the hundredth. Keep the
-- first sample carrying it and its first receipt, even when inserts arrive out of order.
CREATE MATERIALIZED VIEW IF NOT EXISTS host_observations
ENGINE = ReplacingMergeTree(first_delivery)
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(observed_at, 'UTC'))
ORDER BY (host, observed_at, incarnation, kind, id)
AS SELECT * EXCEPT(observed_at), assumeNotNull(observed_at) AS observed_at,
	bitNot(bitShiftLeft(toUInt128(sample), 64) + toUInt128(received_at)) AS first_delivery
FROM host_snapshots WHERE observed_at IS NOT NULL;

-- An acceptance reuses the reviewed turns. Keep the pre-acceptance lock and the
-- interim status together so recovery can verify the subsequent GitHub success.
ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS checkpoint Nullable(String) COMMENT 'PR checkpoint before any acceptance, as JSON.';

ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS review_status Nullable(String) COMMENT 'GitHub node ID of the interim review status.';

-- A claim built on another base, such as a release, stays held after its PR merges there: only a landing on the
-- repository's default branch frees its branch, as `held()` decides, and an open deletion-only PR from
-- `retire/<quest branch>` keeps holding the quest once GitHub deletes that branch.
ALTER TABLE pulls ADD COLUMN IF NOT EXISTS default_branch LowCardinality(Nullable(String)) DEFAULT NULL
	COMMENT 'The repository''s default branch when the row was written; NULL when what wrote it did not carry it (rows before 0052, replayed seeds), read as the repository''s latest recorded one.' AFTER base;

ALTER TABLE repository_names ADD COLUMN IF NOT EXISTS default_branch LowCardinality(Nullable(String)) DEFAULT NULL
	COMMENT 'Default branch observed in repository metadata, including the startup and hourly installation listings.';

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

ALTER TABLE finding_supersessions
	ADD COLUMN IF NOT EXISTS carried_round Nullable(String) COMMENT 'The round, as `harness:session:round`, of the finding on the same PR a later round carried this one into; null where none carried it, or its post predates carriers.' AFTER reason,
	ADD COLUMN IF NOT EXISTS carried_finding Nullable(UInt16) COMMENT 'The carrying finding''s place in carried_round, from 1; null exactly when carried_round is.' AFTER carried_round;

-- A later fix replaces a deferred verdict. Keep each acceptance independently, matched to its
-- reviewed rounds at ingest, before another upload can replace the run or any of its findings.
CREATE TABLE IF NOT EXISTS finding_acceptances (
	repository LowCardinality(String), repository_id UInt64, number UInt32,
	harness LowCardinality(String), session String, round UInt16, finding UInt16,
	named_at DateTime64(3, 'UTC'), ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, finding, named_at)
COMMENT 'Findings deferred in a status-attested review upload, including those since fixed';

-- Recover surviving evidence from before this migration. Match the exact run through its
-- round, including for a moved acceptance with one reviewed run and a status-bearing carry.
INSERT INTO finding_acceptances
WITH accepted AS (
	SELECT *, countIf(carried_from IS NULL) OVER upload AS reviewed,
		groupArrayIf(carried_from, review_status IS NOT NULL) OVER upload AS moved
	FROM review_runs FINAL WHERE outcome = 'findings accepted'
	WINDOW upload AS (PARTITION BY repository, number, named_at)
)
SELECT r.repository, r.repository_id, r.number, r.harness, r.session, r.round, o.finding, r.named_at, r.ingested_at
FROM review_rounds AS r FINAL
INNER JOIN accepted AS a ON (r.repository, r.number, r.named_at, r.head, r.run) = (a.repository, a.number, a.named_at, a.head, a.run)
INNER JOIN finding_outcomes AS o FINAL ON (r.repository, r.number, r.named_at, r.harness, r.session, r.round)
	= (o.repository, o.number, o.named_at, o.harness, o.session, o.round)
WHERE o.outcome = 'deferred' AND o.finding <= r.findings AND (a.review_status IS NOT NULL OR (a.reviewed = 1 AND has(a.moved, a.head)))
	AND (r.repository, r.number, r.harness, r.session, r.round, o.finding, r.named_at) NOT IN (
		SELECT repository, number, harness, session, round, finding, named_at FROM finding_acceptances
	);

ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS push_verified Nullable(Bool) COMMENT 'Telemetry only. NULL if unknown. Use verified_review_runs for enforcement.';

-- Only posts with positive push evidence enter here. Keep attempts distinct across
-- acceptances and moved heads, including a retry with a different interim status.
CREATE TABLE IF NOT EXISTS verified_review_runs (
	repository_id UInt64,
	repository LowCardinality(String),
	number UInt32,
	head FixedString(40),
	run String,
	base_ref LowCardinality(String),
	base_sha FixedString(40),
	sender UInt64,
	level LowCardinality(Nullable(String)),
	outcome LowCardinality(String),
	carried_from Nullable(FixedString(40)),
	review_status Nullable(String),
	review_order Nullable(UInt64),
	checkpoint Nullable(String),
	rules_version Nullable(String),
	disputes String,
	seats Array(Tuple(
		seat String, harness String, session String, round UInt16, score Nullable(UInt8),
		open_findings Array(UInt16), open_high_findings Array(UInt16)
	)) COMMENT 'Gating seats with one-based finding indices excluding low and same-post refutations.',
	named_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, number, head, run, outcome, base_sha, ifNull(review_status, ''))
COMMENT 'Verified review attempts for checkpoint recovery. Acceptance still requires a matching GitHub status.';

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS unpriced_codes Array(String) COMMENT 'Distinct token-max pricing gaps across models. Empty when none reported.';

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS catalog_revision Nullable(String) COMMENT 'Digest of token-max pricing rules and rates, null for older senders.';

-- NULL distinguishes pre-seed rows from a confirmed absence.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS auto_merge Nullable(Bool),
	ADD COLUMN IF NOT EXISTS merge_queue Nullable(Bool);

-- Ordinary edits and reviews replace the PR but say nothing about queue membership.
-- Keep the latest explicit observation independently, including across compaction.
CREATE MATERIALIZED VIEW IF NOT EXISTS pull_merge_queue
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository_id, number)
AS SELECT repository_id, number, base, head_sha, merge_queue, updated_at
FROM pulls WHERE merge_queue IS NOT NULL;

CREATE TABLE IF NOT EXISTS merge_picks (
	repository_id UInt64,
	repository LowCardinality(String),
	number UInt32,
	head FixedString(40),
	mode LowCardinality(String),
	at DateTime64(3, 'UTC'),
	rules_version Nullable(String)
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, number, head)
COMMENT 'Explicit merge picks, latest pick time wins even when posts arrive out of order';

ALTER TABLE pull_events
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0,
	ADD COLUMN IF NOT EXISTS afk_unsure UInt16 DEFAULT 0,
	ADD COLUMN IF NOT EXISTS waiting UInt16 DEFAULT 0;

ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS decisions String DEFAULT '[]',
	ADD COLUMN IF NOT EXISTS author_access Nullable(String),
	ADD COLUMN IF NOT EXISTS changed_codeowners Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_github Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_rules Nullable(Bool);

ALTER TABLE verified_review_runs
	ADD COLUMN IF NOT EXISTS decisions String DEFAULT '[]',
	ADD COLUMN IF NOT EXISTS author_access Nullable(String),
	ADD COLUMN IF NOT EXISTS changed_codeowners Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_github Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_rules Nullable(Bool);

-- New rows store only structured waits. Historical rows keep their text for routing.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String)),
	ADD COLUMN IF NOT EXISTS afk_unsure Bool DEFAULT false;

ALTER TABLE quest_snapshots
	ADD COLUMN IF NOT EXISTS wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String));

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS experiments Map(LowCardinality(String), LowCardinality(String))
	COMMENT 'Concurrent routing assignments by experiment ID. Older rows carry only cohort and arm.';

ALTER TABLE decisions DROP COLUMN IF EXISTS disputes;

-- Older writers omitted the list even when the round flagged new choices.
-- Only an explicit empty list proves the status merely repeated an earlier hold.
ALTER TABLE verified_review_runs ADD COLUMN IF NOT EXISTS propagated Bool DEFAULT false;

ALTER TABLE finding_acceptances
	ADD COLUMN IF NOT EXISTS accepted_by LowCardinality(String) DEFAULT 'maintainer' COMMENT 'Who accepted the deferral: maintainer or advisor' AFTER finding;

ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS accepted_by LowCardinality(Nullable(String)) COMMENT 'Who accepted a findings-accepted run: maintainer or advisor; null otherwise' AFTER outcome;

-- `quest land` settles a squashed PR by pushing the landed commit onto the PR branch before closing it when GitHub does
-- not mark it merged, leaving `pulls.head_sha` at that landed commit rather than the tested `candidate`. Accept `commit`
-- on `queue_landings` so `v_landed` matches either SHA, and match older rows (before senders post `commit`) when the
-- closed PR was closed within two minutes of the trusted landing event.
ALTER TABLE queue_landings
	ADD COLUMN IF NOT EXISTS commit Nullable(FixedString(40))
	COMMENT 'The commit of every landing, including when equal to the candidate. NULL for older senders.'
	AFTER candidate;

DROP TABLE IF EXISTS otel_spans;

DROP TABLE IF EXISTS breakages;

DROP TABLE IF EXISTS transcripts;
