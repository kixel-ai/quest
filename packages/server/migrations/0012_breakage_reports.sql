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

-- Each breakage once: a named incident by its repository and incident, else by its culprit and fix. Each field comes from
-- the latest report naming one, a merged fix's own line before any host's. Reports order by when their fix landed (its
-- merge, else its close for a fix the merge queue landed), else when they observed it, then by sender, then a host's
-- later post first, then by fix, culprit and observation: only a host's revisions of its own reports depend on arrival.
-- The fix and its replacement come as a pair, the culprit's record from the latest reports of the chosen culprit that
-- hold each part, else its PR, and the breakage keeps when it was first observed. A report naming no incident joins the
-- incident whose chosen culprit and fix it names, adding to that row rather than repeating it.
CREATE OR REPLACE VIEW v_breakages AS
WITH
	reports AS (
		SELECT r.repository AS repository, r.incident AS incident, r.fix_repository AS fix_repository, r.fix AS fix,
			r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			(r.replaces_repository, r.replaces) AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at), r.sender,
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.fix_repository, r.fix, r.culprit, r.at) AS rank
		FROM breakage_reports AS r FINAL
		LEFT JOIN pulls AS p FINAL ON p.repository = r.fix_repository AND p.number = r.fix
	),
	-- Each incident's chosen culprit and fix from its own reports, and the first incident to choose each pair.
	choices AS (
		SELECT repository, incident, argMaxIf(culprit, rank, culprit != 0) AS choice,
			argMaxIf((fix_repository, fix), rank, fix != 0) AS pair
		FROM reports
		WHERE incident != ''
		GROUP BY repository, incident
	),
	pairs AS (
		SELECT repository, choice AS culprit, tupleElement(pair, 1) AS fix_repository, tupleElement(pair, 2) AS fix,
			min(incident) AS first_incident
		FROM choices
		WHERE choice != 0 AND tupleElement(pair, 2) != 0
		GROUP BY repository, culprit, fix_repository, fix
	),
	grouped AS (
		SELECT r.repository AS repository, if(r.incident = '', q.first_incident, r.incident) AS incident,
			r.fix_repository AS fix_repository, r.fix AS fix, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer,
			r.severity AS severity, r.at AS at, r.replacement AS replacement, r.record AS record, r.rank AS rank
		FROM reports AS r
		LEFT JOIN pairs AS q ON q.repository = r.repository AND q.culprit = r.culprit
			AND q.fix_repository = r.fix_repository AND q.fix = r.fix
	),
	folded AS (
		SELECT repository, incident,
			argMaxIf((fix_repository, fix, replacement), rank, fix != 0) AS owner,
			argMaxIf(culprit, rank, culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, found IS NOT NULL) AS finder,
			argMaxIf(severity, rank, severity IS NOT NULL) AS latest_severity,
			min(at) AS first_at
		FROM grouped
		GROUP BY repository, incident, if(incident = '', fix_repository, '') AS fix_repository_key,
			if(incident = '', fix, 0) AS fix_key, if(incident = '', culprit, 0) AS culprit_key
	),
	culprits AS (
		SELECT *, arrayMap(x -> tupleElement(x, 3), arrayFilter(x -> tupleElement(x, 2) = chosen, records)) AS held
		FROM folded
	)
SELECT
	f.repository AS repository, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at) AS culprit_merged,
	tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2) AS culprit_tier,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3), c.size) AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	tupleElement(f.owner, 1) AS fix_repository, tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	tupleElement(tupleElement(f.owner, 3), 1) AS replaces_repository, tupleElement(tupleElement(f.owner, 3), 2) AS replaces,
	f.first_at AS at
FROM culprits AS f
LEFT JOIN pulls AS c FINAL ON c.repository = f.repository AND c.number = f.chosen
COMMENT 'Escaped bugs, one row per breakage folded from breakage_reports: culprit PR, fix PR (possibly another repository), and finder';

-- Each PR's agent spend by role, and the spend of the later fixes naming it as their culprit, a fix's spend split
-- equally over the culprits it names (in any repository).
CREATE OR REPLACE VIEW v_pr_cost AS
WITH spend AS (
	SELECT repository, number, count() AS sessions, sum(cost) AS spent, countIf(NOT cost_complete) AS incomplete,
		sumIf(cost, role IN ('planning', 'implementing')) AS writing_cost,
		sumIf(cost, role IN ('reviewing', 'classifying')) AS review_cost,
		sumIf(cost, role = 'iterating') AS iterate_cost,
		sumIf(cost, role NOT IN ('planning', 'implementing', 'reviewing', 'classifying', 'iterating')) AS other_cost
	FROM v_session_pulls
	GROUP BY repository, number
),
-- Distinct culprit-fix pairs: one fix closing several incidents of a culprit counts once.
named AS (
	SELECT repository, culprit, fix_repository, fix, count() OVER (PARTITION BY fix_repository, fix) AS culprits
	FROM (SELECT DISTINCT repository, culprit, fix_repository, fix FROM v_breakages WHERE fix != 0 AND culprit != 0)
),
fixes AS (
	SELECT n.repository AS repository, n.culprit AS number, count() AS fixes, sum(s.spent / n.culprits) AS fix_cost,
		-- A fix with no recorded sessions yet has unknown spend, not $0.
		countIf(s.sessions = 0 OR s.incomplete > 0) AS incomplete_fixes
	FROM named AS n
	LEFT JOIN spend AS s ON s.repository = n.fix_repository AND s.number = n.fix
	GROUP BY repository, number
),
keys AS (
	SELECT DISTINCT repository, number FROM (SELECT repository, number FROM spend UNION ALL SELECT repository, number FROM fixes)
)
SELECT
	k.repository AS repository, k.number AS number, nullIf(p.title, '') AS title, nullIf(p.state, '') AS state,
	p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	s.sessions AS sessions, s.spent AS cost, s.writing_cost AS writing_cost, s.review_cost AS review_cost,
	s.iterate_cost AS iterate_cost, s.other_cost AS other_cost,
	f.fixes AS fixes, f.fix_cost AS fix_cost, s.spent + f.fix_cost AS total_cost,
	-- A culprit known only through a fix has no recorded spend of its own, so its spend is a lower bound.
	(s.sessions > 0 AND s.incomplete = 0)::Bool AS cost_complete, (f.incomplete_fixes = 0)::Bool AS fix_cost_complete,
	(cost_complete AND fix_cost_complete)::Bool AS total_cost_complete
FROM keys AS k
LEFT JOIN spend AS s ON s.repository = k.repository AND s.number = k.number
LEFT JOIN fixes AS f ON f.repository = k.repository AND f.number = k.number
LEFT JOIN pulls AS p FINAL ON p.repository = k.repository AND p.number = k.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost';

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
		SELECT repository, number, landed_at FROM v_landed WHERE landed_at <= now64(3) - INTERVAL 7 DAY
	),
	escaped AS (
		SELECT DISTINCT b.repository AS repository, b.culprit AS number FROM v_breakages AS b
		INNER JOIN mature AS l ON l.repository = b.repository AND l.number = b.culprit
		WHERE b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost, min(cost_complete) AS cost_complete
		FROM v_priced_sessions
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
			countIf((w.repository, w.number) IN (SELECT repository, number FROM mature)) AS merged_7d,
			countIf((w.repository, w.number) IN escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN rounds AS r ON r.repository = w.repository AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost_complete AS cost_complete, c.cost / c.sessions AS cost_per_session, c.cost_complete AS cost_per_session_complete,
	p.pulls AS pulls, p.reviewed_pulls AS reviewed_pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds and first-round findings per reviewed PR, and 7-day escaped-bug rate from trusted landing by (size, role, model, effort)';

-- Escaped bugs with their culprit's writers and reviewers (as its PR body recorded them and as sessions and review
-- rounds observed them), their finder, and their fix, which may be in another repository.
CREATE OR REPLACE VIEW v_escaped_bugs AS
WITH
	writers AS (
		SELECT repository, number, groupUniqArray(CAST((harness, assumeNotNull(model), assumeNotNull(effort)), 'Tuple(harness String, model String, effort String)')) AS writers
		FROM v_session_pulls
		WHERE role = 'implementing' AND model IS NOT NULL
		GROUP BY repository, number
	),
	reviewers AS (
		SELECT repository, number, groupUniqArrayIf(CAST((harness, model, effort), 'Tuple(harness String, model String, effort String)'), seat != 'shadow') AS reviewers
		FROM review_rounds FINAL
		GROUP BY repository, number
	),
	fix_spend AS (
		SELECT repository, number, sum(cost) AS cost FROM v_session_pulls GROUP BY repository, number
	)
SELECT
	b.repository AS culprit_repository, nullIf(b.culprit, 0) AS culprit, nullIf(c.title, '') AS culprit_title,
	nullIf(c.author, '') AS culprit_author, b.culprit_merged AS culprit_merged, b.culprit_tier AS culprit_tier,
	b.culprit_size AS culprit_size, b.culprit_writers AS recorded_writers, b.culprit_reviewers AS recorded_reviewers,
	w.writers AS session_writers, r.reviewers AS round_reviewers,
	b.fix_repository AS fix_repository, nullIf(b.fix, 0) AS fix, nullIf(b.incident, '') AS incident,
	b.found AS found, b.reviewer AS finder_reviewer, b.severity AS severity,
	b.replaces_repository AS replaces_repository, b.replaces AS replaces, b.at AS found_at,
	if(b.culprit_merged IS NULL, NULL, dateDiff('second', b.culprit_merged, b.at) / 86400) AS days_to_find,
	if(b.fix = 0, NULL, s.cost) AS fix_cost,
	toBool(b.fix != 0 AND b.fix_repository != b.repository) AS cross_repository
FROM v_breakages AS b
LEFT JOIN pulls AS c FINAL ON c.repository = b.repository AND c.number = b.culprit
LEFT JOIN writers AS w ON w.repository = b.repository AND w.number = b.culprit
LEFT JOIN reviewers AS r ON r.repository = b.repository AND r.number = b.culprit
LEFT JOIN fix_spend AS s ON s.repository = b.fix_repository AND s.number = b.fix
COMMENT 'Breakages joined to culprit writers/reviewers (recorded and observed), finder, and fix';

-- The dashboard aggregates that read breakages, recreated over v_breakages.
DROP VIEW IF EXISTS ui_merges;

-- Landed PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_merges
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, day)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository, number) IN (SELECT fix_repository, fix FROM v_breakages WHERE fix != 0 AND at <= now64(3)) AS fixes,
		match(body, '(?m)^(?i:Reverts) [^[:space:]]+#[0-9]+[[:blank:]]*\\r?$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, repository
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';

DROP VIEW IF EXISTS ui_culprits;

-- PRs landed in each window by writer model and review tier, and how many a breakage names as its culprit. Writers are
-- the implementing and iterating sessions. Only a review naming the landed head can establish its tier.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_culprits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, writers AS (
	SELECT DISTINCT repository, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
), heads AS (
	SELECT repository, number, head, argMax(tier, ingested_at) AS tier FROM review_runs FINAL GROUP BY repository, number, head
)
SELECT 0::Int64 AS observed_ms, days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT l.repository AS repository, l.landed_at AS at, nullIf(w.model, '') AS model,
		nullIf(h.tier, '') AS risk_tier,
		(l.repository, l.number) IN (SELECT repository, culprit FROM v_breakages WHERE at <= now64(3)) AS culprit
	FROM v_landed AS l
	LEFT JOIN writers AS w ON w.repository = l.repository AND w.number = l.number
	LEFT JOIN heads AS h ON h.repository = l.repository AND h.number = l.number AND h.head = l.head_sha
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and risk tier';

-- The one-row-per-key table its readers left. Pre-production, so its rows are not carried over: the import refills them.
DROP TABLE IF EXISTS breakages;
