ALTER TABLE review_runs ADD COLUMN IF NOT EXISTS push_verified Nullable(Bool) COMMENT 'Telemetry only. NULL if unknown. Use verified_review_runs for enforcement.';
CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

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
