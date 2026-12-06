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

-- Keep the first version of a retried request, then the latest distinct decision for each source.
CREATE OR REPLACE VIEW v_latest_breakage_overrides AS
SELECT *
FROM (SELECT * FROM breakage_overrides ORDER BY written_at, request LIMIT 1 BY request)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY source;

-- The latest effect owns each exact key. Absorbed pairs suppress raw bare reports only.
CREATE OR REPLACE VIEW v_breakage_override_effects AS
SELECT *
FROM (
	SELECT *, (source, false) AS key, false AS replacement
	FROM v_latest_breakage_overrides WHERE removed OR source != destination
	UNION ALL
	SELECT *, (destination, false) AS key, true AS replacement
	FROM v_latest_breakage_overrides WHERE NOT removed
	UNION ALL
	SELECT v_latest_breakage_overrides.*, (pair, true) AS key, false AS replacement
	FROM v_latest_breakage_overrides
	ARRAY JOIN [source_pair, destination_pair] AS pair
	WHERE pair.1 != 0
)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY key;

-- Apply decisions before 0017's fold so replays cannot restore a moved or removed attribution through another report.
-- Corrected rows rank ahead of signed fixes and host reports, including when a decision clears a field.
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
		WHERE state = 'admitted' AND (NOT {corrected:Bool} OR (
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
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at) AS culprit_merged,
	tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2) AS culprit_tier,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3), c.size) AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	names[f.owner_repository_id] AS fix_repository, f.owner_repository_id AS fix_repository_id,
	tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	if(f.replaces_id = 0, NULL, names[f.replaces_id]) AS replaces_repository, f.replaces_id AS replaces_repository_id,
	tupleElement(tupleElement(f.owner, 3), 2) AS replaces, f.first_at AS at
FROM culprits AS f
LEFT JOIN v_pulls AS c ON c.repository_id = f.repository_id AND c.number = f.chosen;

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Admitted breakage reports folded by repository ID before maintainer decisions';

CREATE OR REPLACE VIEW v_breakages AS
SELECT * FROM v_folded_breakages(corrected = true)
COMMENT 'Escaped bugs folded from admitted breakage reports and maintainer decisions, by repository ID';
