-- Derive durations at ingestion with the same interval arithmetic as quest usage. Existing rows have no turn or
-- CPU measurements in this column and contribute their recorded span as unknown until imported or resent.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS timing Tuple(
	active_ms Nullable(UInt64), wait_ms Nullable(UInt64), unknown_ms UInt64, cpu_ms Nullable(Float64),
	waits_by_kind_ms Map(String, UInt64)
) DEFAULT (NULL, NULL, duration_ms, NULL, map());

CREATE OR REPLACE VIEW v_pr_benchmark AS
WITH session_shares AS (
	SELECT repository, arrayJoin(pulls) AS number, length(pulls) AS share,
		input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, timing
	FROM sessions FINAL WHERE notEmpty(pulls)
), measured AS (
	SELECT repository, number, count() AS sessions,
		sum(input_tokens / share) AS input_tokens, sum(cache_read_tokens / share) AS cache_read_tokens,
		sum(cache_write_tokens / share) AS cache_write_tokens, sum(output_tokens / share) AS output_tokens,
		sumOrNull(timing.active_ms / share) AS active_ms, sumOrNull(timing.wait_ms / share) AS wait_ms,
		sum(timing.unknown_ms / share) AS unknown_ms, sumOrNull(timing.cpu_ms / share) AS observed_cpu_ms,
		countIf(isNull(timing.active_ms)) AS sessions_without_turns, countIf(isNull(timing.wait_ms)) AS sessions_without_waits,
		sumMap(mapApply((kind, ms) -> (kind, ms / share), timing.waits_by_kind_ms)) AS waits_by_kind_ms
	FROM session_shares GROUP BY repository, number
), risk AS (
	SELECT repository, number, head,
		argMax((tier, risk_reason, outcome), (ingested_at, run)) AS review
	FROM review_runs FINAL GROUP BY repository, number, head
), keys AS (
	SELECT DISTINCT repository, number FROM (
		SELECT repository, number FROM measured UNION ALL SELECT repository, number FROM pulls FINAL
	)
)
SELECT k.repository AS repository, k.number AS number, nullIf(p.title, '') AS title, nullIf(p.state, '') AS state,
	nullIf(r.review.1, '') AS risk_tier, nullIf(r.review.2, '') AS risk_reason, nullIf(r.review.3, '') AS review_outcome,
	m.sessions AS sessions, m.input_tokens AS input_tokens, m.cache_read_tokens AS cache_read_tokens,
	m.cache_write_tokens AS cache_write_tokens, m.output_tokens AS output_tokens, m.active_ms AS active_ms,
	m.wait_ms AS wait_ms, if(m.sessions > 0, m.unknown_ms, NULL) AS unknown_ms, m.observed_cpu_ms AS observed_cpu_ms,
	m.sessions_without_turns AS sessions_without_turns, m.sessions_without_waits AS sessions_without_waits,
	m.waits_by_kind_ms AS waits_by_kind_ms,
	concat('https://github.com/', k.repository, '/pull/', toString(k.number)) AS pr_url
FROM keys AS k
LEFT JOIN pulls AS p FINAL ON (k.repository, k.number) = (p.repository, p.number)
LEFT JOIN measured AS m ON (k.repository, k.number) = (m.repository, m.number)
LEFT JOIN risk AS r ON (k.repository, k.number, p.head_sha) = (r.repository, r.number, r.head)
COMMENT 'Lifetime per-PR tokens, observed CPU, measured and unknown time, and current-head review risk';

CREATE OR REPLACE VIEW v_pr_review_rounds AS
SELECT repository, number, toString(head) AS head, run, harness, session, model, effort, seat, round, score, findings,
	concat('https://github.com/', repository, '/pull/', toString(number)) AS pr_url
FROM review_rounds FINAL
COMMENT 'Each recorded PR review round with its seat, model, score, and finding count';

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_benchmark
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, * FROM v_pr_benchmark
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: lifetime per-PR tokens, timing, CPU, and risk';

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_review_rounds
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, * FROM v_pr_review_rounds
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: per-PR review rounds';

-- A selected PR shows its lifetime breakages. Keep the activity-window subsets for the aggregate panels.
DROP VIEW IF EXISTS ui_bugs;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_bugs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, found_at)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)) AS culprit_url,
	concat('https://github.com/', fix_repository, '/pull/', toString(fix)) AS fix_url
FROM (
	SELECT b.*, coalesce(l.landed_at, b.culprit_merged) AS culprit_landed FROM v_escaped_bugs AS b
	LEFT JOIN (SELECT repository, number, toNullable(landed_at) AS landed_at FROM v_landed) AS l
		ON l.repository = b.culprit_repository AND l.number = b.culprit
) ARRAY JOIN [0, 1, 7, 30] AS days
WHERE found_at <= now64(3) AND (days = 0 OR found_at >= now64(3) - toIntervalDay(days))
	AND (culprit_landed IS NULL OR found_at >= culprit_landed)
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: escaped bugs per window (0 is lifetime) and culprit repository';
