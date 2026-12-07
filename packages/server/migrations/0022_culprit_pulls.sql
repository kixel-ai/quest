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

-- 0020's fold, falling back to the culprit's read record where reports carry none, and leaving out a culprit link
-- GitHub answered with no PR, as the host's sender did.
CREATE OR REPLACE VIEW v_folded_breakages AS
WITH
	(SELECT names FROM v_repository_lookup) AS names, (SELECT admitted FROM v_repository_lookup) AS admitted,
	inputs AS (
		WITH (repository_id, '', culprit, fix_repository_id, fix) AS pair_key,
			(repository_id, incident, if(incident = '', culprit, 0), if(incident = '', fix_repository_id, 0),
				if(incident = '', fix, 0)) AS row_key
		SELECT repository_id, incident, fix_repository_id, fix, culprit, found, reviewer, severity, at,
			if(replaces_admitted, (replaces_repository_id, replaces), (0::UInt64, CAST(NULL, 'Nullable(UInt32)')))
				AS replacement,
			culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers,
			sender, ingested_at, toDateTime64(0, 9, 'UTC') AS corrected_at
		FROM v_breakage_references
		-- Only an explicit pair target can also suppress named reports of that pair.
		-- A link to no PR is left out before folding, so it never displaces another report of its incident.
		-- The reported view keeps it, so the override command can still correct it.
		WHERE state = 'admitted'
			AND (NOT {corrected:Bool}
				OR (repository_id, culprit) NOT IN (SELECT repository_id, number FROM culprit_pulls FINAL WHERE missing))
			AND (NOT {corrected:Bool} OR (
			NOT arrayExists(key -> key IN (SELECT key FROM v_breakage_override_effects),
				[(row_key, false), (row_key, true)])
			AND pair_key NOT IN (SELECT source FROM v_latest_breakage_overrides WHERE source.2 = '')
		))
		UNION ALL
		SELECT repository_id, incident, fix_repository_id, fix, culprit, found, reviewer, severity, at,
			if(has(admitted, replaces_repository_id), (replaces_repository_id, replaces),
				(0::UInt64, CAST(NULL, 'Nullable(UInt32)'))),
			culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers,
			0::UInt64, toDateTime64(0, 3, 'UTC'), written_at
		FROM v_breakage_override_effects
		WHERE {corrected:Bool} AND replacement AND has(admitted, repository_id)
			AND (fix = 0 OR has(admitted, fix_repository_id))
	),
	reports AS (
		SELECT r.repository_id AS repository_id, r.incident AS incident, r.fix_repository_id AS fix_repository_id,
			r.fix AS fix, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			r.corrected_at != 0 AS corrected, r.replacement AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.corrected_at, r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at),
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.sender, r.fix_repository_id, r.fix, r.culprit,
				r.at) AS rank
		FROM inputs AS r
		LEFT JOIN v_pulls AS p ON p.repository_id = r.fix_repository_id AND p.number = r.fix
	),
	-- Each incident's chosen culprit and fix from its own reports, and the first incident to choose each pair.
	choices AS (
		SELECT repository_id, incident, argMaxIf(culprit, rank, corrected OR culprit != 0) AS choice,
			argMaxIf((fix_repository_id, fix), rank, corrected OR fix != 0) AS pair
		FROM reports
		WHERE incident != ''
		GROUP BY repository_id, incident
	),
	pairs AS (
		SELECT repository_id, choice AS culprit, tupleElement(pair, 1) AS fix_repository_id, tupleElement(pair, 2) AS fix,
			min(incident) AS first_incident
		FROM choices
		WHERE choice != 0 AND tupleElement(pair, 2) != 0
		GROUP BY repository_id, culprit, fix_repository_id, fix
	),
	grouped AS (
		SELECT r.repository_id AS repository_id, if(r.incident = '' AND NOT r.corrected, q.first_incident, r.incident) AS incident,
			r.fix_repository_id AS fix_repository_id, r.fix AS fix, r.culprit AS culprit, r.found AS found,
			r.reviewer AS reviewer, r.severity AS severity, r.at AS at, r.replacement AS replacement, r.record AS record,
			r.corrected AS corrected, r.rank AS rank
		FROM reports AS r
		LEFT JOIN pairs AS q ON q.repository_id = r.repository_id AND q.culprit = r.culprit
			AND q.fix_repository_id = r.fix_repository_id AND q.fix = r.fix
	),
	folded AS (
		SELECT repository_id, incident,
			argMaxIf((fix_repository_id, fix, replacement), rank, corrected OR fix != 0) AS owner,
			argMaxIf(culprit, rank, corrected OR culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, corrected OR found IS NOT NULL) AS finder,
			tupleElement(argMaxIf(tuple(severity), rank, corrected OR severity IS NOT NULL), 1) AS latest_severity,
			max(tupleElement(rank, 1)) AS correction_at,
			if(correction_at != 0, argMaxIf(at, rank, corrected), min(at)) AS first_at
		FROM grouped
		GROUP BY repository_id, incident, if(incident = '', fix_repository_id, 0) AS fix_repository_key,
			if(incident = '', fix, 0) AS fix_key, if(incident = '', culprit, 0) AS culprit_key
	),
	culprits AS (
		SELECT *, arrayMap(x -> tupleElement(x, 3), arrayFilter(x -> tupleElement(x, 2) = chosen
			AND (correction_at = 0 OR tupleElement(tupleElement(x, 1), 1) = correction_at), records)) AS held,
			tupleElement(owner, 1) AS owner_repository_id, tupleElement(tupleElement(owner, 3), 1) AS replaces_id
		FROM folded
	)
SELECT
	names[f.repository_id] AS repository, f.repository_id AS repository_id, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at, u.merged_at)
		AS culprit_merged,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2), u.tier) AS culprit_tier,
	-- The read size is the later one only while the read merge is one the local row has yet to record.
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3),
		if(u.merged_at IS NOT NULL AND c.merged_at IS NULL, coalesce(u.size, c.size), coalesce(c.size, u.size)))
		AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	names[f.owner_repository_id] AS fix_repository, f.owner_repository_id AS fix_repository_id,
	tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	if(f.replaces_id = 0, NULL, names[f.replaces_id]) AS replaces_repository, f.replaces_id AS replaces_repository_id,
	tupleElement(tupleElement(f.owner, 3), 2) AS replaces, f.first_at AS at
FROM culprits AS f
LEFT JOIN v_pulls AS c ON c.repository_id = f.repository_id AND c.number = f.chosen
LEFT JOIN (SELECT * FROM culprit_pulls FINAL WHERE NOT missing) AS u
	ON u.repository_id = f.repository_id AND u.number = f.chosen;

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Admitted breakage reports folded by repository ID before maintainer decisions';

CREATE OR REPLACE VIEW v_breakages AS
SELECT * FROM v_folded_breakages(corrected = true)
COMMENT 'Escaped bugs folded from admitted breakage reports and maintainer decisions, by repository ID';

-- 0017's cells, counting a read culprit's landing beside its escape.
CREATE OR REPLACE VIEW v_model_cells AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	-- Reviews resolve by the ID their post carried, else by the name as of when it was read.
	rounds AS (
		SELECT id, unresolved, number,
			uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
			sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
		FROM v_review_rounds
		GROUP BY id, unresolved, number
	),
	reviewed AS (
		SELECT DISTINCT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id, if(id = 0, repository, '') AS unresolved, number FROM review_runs FINAL
	),
	-- A culprit read from GitHub because no merged pulls row held it lands at its read merge, so its escape counts
	-- against its own landing.
	mature AS (
		SELECT repository, repository_id, number, landed_at FROM v_landed WHERE landed_at <= now64(3) - INTERVAL 7 DAY
		UNION ALL
		SELECT '' AS repository, repository_id, number, assumeNotNull(merged_at) AS landed_at
		FROM culprit_pulls FINAL
		WHERE NOT missing AND merged_at IS NOT NULL AND merged_at <= now64(3) - INTERVAL 7 DAY
			AND (repository_id, number) NOT IN (SELECT repository_id, number FROM v_landed)
	),
	-- Each culprit PR found within 7 days of landing, once however many breakages name it.
	escaped AS (
		SELECT DISTINCT b.repository_id AS repository_id, b.culprit AS number FROM v_breakages AS b
		INNER JOIN mature AS l ON l.repository_id = b.repository_id AND l.number = b.culprit
		WHERE b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost, min(cost_complete) AS cost_complete
		FROM v_priced_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	-- Each PR a cell worked on once across its repository's names.
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository_id, if(repository_id = 0, repository, '') AS unresolved, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			countIf((w.repository_id, w.unresolved, w.number) IN reviewed) AS reviewed_pulls,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.rounds, 0), (w.repository_id, w.unresolved, w.number) IN reviewed)) AS rounds_per_pull,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.first_round_findings, 0), (w.repository_id, w.unresolved, w.number) IN reviewed))
				AS first_round_findings_per_pull,
			countIf((w.repository_id, w.unresolved, w.number) IN (
				SELECT repository_id, if(repository_id = 0, repository, ''), number FROM mature
			)) AS merged_7d,
			countIf((w.repository_id, w.number) IN escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN rounds AS r ON r.id = w.repository_id AND r.unresolved = w.unresolved AND r.number = w.number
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
