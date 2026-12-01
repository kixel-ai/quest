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
COMMENT 'One quest review run per PR head; read v_review_runs';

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
