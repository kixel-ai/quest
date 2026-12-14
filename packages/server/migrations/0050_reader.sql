-- ClickHouse plans each reference to a view separately. Emit all effects of a decision in one pass,
-- keeping exact keys distinct from absorbed bare pairs and retaining the latest effect per key.
CREATE OR REPLACE VIEW v_breakage_override_effects AS
SELECT o.*, (effect.1, effect.2) AS key, effect.3 AS replacement
FROM v_latest_breakage_overrides AS o
ARRAY JOIN arrayFilter(e -> e.4, [
	(source, false, false, removed OR source != destination),
	(destination, false, true, NOT removed),
	(source_pair, true, false, source_pair.1 != 0),
	(destination_pair, true, false, destination_pair.1 != 0)
]) AS effect
ORDER BY written_at DESC, request DESC
LIMIT 1 BY key;

-- Both joins need only ID-keyed pull metadata. Read pulls FINAL without building the display name maps.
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
		LEFT JOIN pulls AS p FINAL ON p.repository_id = r.fix_repository_id AND p.number = r.fix
	),
	-- Carry each named incident's winning pair on its reports instead of joining a second copy of reports.
	-- Bare reports nominate their own pair, but only a named incident with a complete pair can absorb them.
	choices AS (
		SELECT *,
			if(incident = '', culprit, argMaxIf(culprit, rank, corrected OR culprit != 0) OVER by_incident) AS choice,
			if(incident = '', (fix_repository_id, fix),
				argMaxIf((fix_repository_id, fix), rank, corrected OR fix != 0) OVER by_incident) AS pair
		FROM reports
		WINDOW by_incident AS (PARTITION BY repository_id, incident)
	),
	grouped AS (
		SELECT * EXCEPT incident,
			if(incident = '' AND NOT corrected,
				minIf(incident, incident != '' AND choice != 0 AND pair.2 != 0)
					OVER (PARTITION BY repository_id, choice, pair), incident) AS incident
		FROM choices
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
LEFT JOIN pulls AS c FINAL ON c.repository_id = f.repository_id AND c.number = f.chosen
LEFT JOIN (SELECT * FROM culprit_pulls FINAL WHERE NOT missing) AS u
	ON u.repository_id = f.repository_id AND u.number = f.chosen;

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Admitted breakage reports folded by repository ID before maintainer decisions';

CREATE OR REPLACE VIEW v_breakages AS
SELECT * FROM v_folded_breakages(corrected = true)
COMMENT 'Escaped bugs folded from admitted breakage reports and maintainer decisions, by repository ID';

-- Compute model maturity and escapes from one expansion of v_landed.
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
		SELECT DISTINCT if(repository_id != 0, repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number
		FROM review_runs FINAL
	),
	-- One row per mature PR, even when several breakages fall inside its window. Keep unresolved
	-- repositories separate as in worked. Only resolved IDs can have admitted breakages.
	mature AS (
		SELECT l.repository_id AS id, if(id = 0, l.repository, '') AS unresolved, l.number AS number,
			true AS merged, countIf(b.culprit != 0 AND b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped
		FROM v_landed AS l
		LEFT JOIN v_breakages AS b ON b.repository_id = l.repository_id AND b.culprit = l.number
		WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
		GROUP BY id, unresolved, number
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
			countIf(m.merged) AS merged_7d, countIf(m.escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN mature AS m ON m.id = w.repository_id AND m.unresolved = w.unresolved AND m.number = w.number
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
