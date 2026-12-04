-- Applied migrations never change, so this redefines 0006's v_model_cells. Cost and quality by (size, role, model,
-- effort): the cell's sessions and spend; over its PRs a review run recorded (a low-risk run with no rounds counts zero
-- rounds), gating review rounds and first-round findings per PR, null when it has none; and over all its PRs, the
-- share merged over 7 days ago that a breakage found within 7 days after merge names as its culprit.
CREATE OR REPLACE VIEW v_model_cells AS
WITH
	rounds AS (
		SELECT repository, number,
			uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
			sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
		FROM review_rounds FINAL
		GROUP BY repository, number
	),
	reviewed AS (
		SELECT DISTINCT repository, number FROM review_runs FINAL
	),
	mature AS (
		SELECT repository, number FROM pulls FINAL
		WHERE state = 'merged' AND merged_at <= now64(3) - INTERVAL 7 DAY
	),
	escaped AS (
		SELECT DISTINCT repository, culprit AS number FROM breakages FINAL
		WHERE culprit != 0 AND culprit_merged IS NOT NULL AND at >= culprit_merged AND at <= culprit_merged + INTERVAL 7 DAY
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost
		FROM v_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			countIf((w.repository, w.number) IN reviewed) AS reviewed_pulls,
			if(reviewed_pulls = 0, NULL, avgIf(ifNull(r.rounds, 0), (w.repository, w.number) IN reviewed)) AS rounds_per_pull,
			if(reviewed_pulls = 0, NULL, avgIf(ifNull(r.first_round_findings, 0), (w.repository, w.number) IN reviewed))
				AS first_round_findings_per_pull,
			countIf((w.repository, w.number) IN mature) AS merged_7d,
			countIf((w.repository, w.number) IN mature AND (w.repository, w.number) IN escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN rounds AS r ON r.repository = w.repository AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost / c.sessions AS cost_per_session, p.pulls AS pulls, p.reviewed_pulls AS reviewed_pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds and first-round findings per reviewed PR, and 7-day escaped-bug rate by (size, role, model, effort)';
