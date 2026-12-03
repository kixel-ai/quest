-- Attribution edits are separate, append-only evidence. Historical imports can replace their own reports and cannot
-- replace a maintainer's decision. GitHub IDs keep the source and replacement keys stable when repository names move.
ALTER TABLE breakage_reports
	ADD COLUMN IF NOT EXISTS repository_id UInt64,
	ADD COLUMN IF NOT EXISTS fix_repository_id UInt64,
	ADD COLUMN IF NOT EXISTS identity_at Nullable(DateTime64(3, 'UTC')),
	MODIFY ORDER BY (repository, incident, sender, fix_repository, fix, culprit, at, repository_id, fix_repository_id);

CREATE TABLE IF NOT EXISTS breakage_repository_names (
	repository LowCardinality(String),
	repository_id UInt64,
	at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree
ORDER BY (repository, at, repository_id)
COMMENT 'Repository names observed in archive contexts or signed GitHub PR deliveries';

CREATE OR REPLACE VIEW v_breakage_repository_names AS
SELECT repository_id, argMax(repository, (at, repository)) AS repository
FROM breakage_repository_names
GROUP BY repository_id;

-- An archived post or signed payload can supply an ID directly. Otherwise a name has the owner evidenced at the
-- observation, not the owner when a delayed delivery arrives. A name with no evidence at that time stays unresolved.
CREATE OR REPLACE VIEW v_identified_breakage_reports AS
WITH (
	SELECT mapFromArrays(groupArray(repository), groupArray(observations))
	FROM (
		SELECT repository, arrayReverseSort(groupArray((at, id))) AS observations
		FROM (
			SELECT repository, at, if(uniqExact(repository_id) = 1, any(repository_id), 0) AS id
			FROM breakage_repository_names
			GROUP BY repository, at
		)
		GROUP BY repository
	)
) AS history, (
	SELECT mapFromArrays(groupArray(repository_id), groupArray(repository)) FROM v_breakage_repository_names
) AS names, identified AS (
	SELECT r.* EXCEPT (repository_id, fix_repository_id),
		if(r.repository_id != 0, r.repository_id,
			arrayFirst(x -> x.1 <= coalesce(r.identity_at, r.at), history[r.repository]).2) AS repository_id,
		if(r.fix_repository_id != 0, r.fix_repository_id,
			arrayFirst(x -> x.1 <= coalesce(r.identity_at, r.at), history[r.fix_repository]).2) AS fix_repository_id
	FROM breakage_reports AS r FINAL
)
SELECT r.* EXCEPT (repository, fix_repository),
	coalesce(nullIf(names[r.repository_id], ''), r.repository) AS repository,
	coalesce(nullIf(names[r.fix_repository_id], ''), r.fix_repository) AS fix_repository
FROM identified AS r;

-- Each breakage once: a named incident by its repository and incident, else by its culprit and fix. Each field comes from
-- the latest report naming one, a merged fix's own line before any host's. Reports order by when their fix landed (its
-- merge, else its close for a fix the merge queue landed), else when they observed it, then a host's later post first,
-- then by sender, fix, culprit and observation: only hosts' revisions of an observation depend on arrival.
-- The fix and its replacement come as a pair, the culprit's record from the latest reports of the chosen culprit that
-- hold each part, else its PR, and the breakage keeps when it was first observed. A report naming no incident joins the
-- incident whose chosen culprit and fix it names, adding to that row rather than repeating it.
CREATE OR REPLACE VIEW v_reported_breakages AS
WITH
	reports AS (
		SELECT r.repository AS repository, r.repository_id AS repository_id, r.incident AS incident, r.fix_repository AS fix_repository, r.fix AS fix,
			r.fix_repository_id AS fix_repository_id, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			(r.replaces_repository, r.replaces) AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at),
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.sender, r.fix_repository, r.fix, r.culprit, r.at) AS rank
		FROM v_identified_breakage_reports AS r
		LEFT JOIN pulls AS p FINAL ON p.repository = r.fix_repository AND p.number = r.fix
	),
	-- Each incident's chosen culprit and fix from its own reports, and the first incident to choose each pair.
	choices AS (
		SELECT repository, repository_id, incident, argMaxIf(culprit, rank, culprit != 0) AS choice,
			argMaxIf((fix_repository, fix, fix_repository_id), rank, fix != 0) AS pair
		FROM reports
		WHERE incident != ''
		GROUP BY repository, repository_id, incident
	),
	pairs AS (
		SELECT repository, repository_id, choice AS culprit, tupleElement(pair, 1) AS fix_repository,
			tupleElement(pair, 2) AS fix, tupleElement(pair, 3) AS fix_repository_id,
			min(incident) AS first_incident
		FROM choices
		WHERE choice != 0 AND tupleElement(pair, 2) != 0
		GROUP BY repository, repository_id, culprit, fix_repository, fix, fix_repository_id
	),
	grouped AS (
		SELECT r.repository AS repository, r.repository_id AS repository_id, if(r.incident = '', q.first_incident, r.incident) AS incident,
			r.fix_repository AS fix_repository, r.fix AS fix, r.fix_repository_id AS fix_repository_id, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer,
			r.severity AS severity, r.at AS at, r.replacement AS replacement, r.record AS record, r.rank AS rank
		FROM reports AS r
		LEFT JOIN pairs AS q ON q.repository = r.repository AND q.repository_id = r.repository_id AND q.culprit = r.culprit
			AND q.fix_repository = r.fix_repository AND q.fix = r.fix AND q.fix_repository_id = r.fix_repository_id
	),
	folded AS (
		SELECT repository, repository_id, incident,
			argMaxIf((fix_repository, fix, replacement, fix_repository_id), rank, fix != 0) AS owner,
			argMaxIf(culprit, rank, culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, found IS NOT NULL) AS finder,
			argMaxIf(severity, rank, severity IS NOT NULL) AS latest_severity,
			min(at) AS first_at
		FROM grouped
		GROUP BY repository, repository_id, incident, if(incident = '', fix_repository, '') AS fix_repository_key,
			if(incident = '', fix_repository_id, 0) AS fix_repository_id_key,
			if(incident = '', fix, 0) AS fix_key, if(incident = '', culprit, 0) AS culprit_key
	),
	culprits AS (
		SELECT *, arrayMap(x -> tupleElement(x, 3), arrayFilter(x -> tupleElement(x, 2) = chosen, records)) AS held
		FROM folded
	)
SELECT
	f.repository AS repository, f.repository_id AS repository_id, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at) AS culprit_merged,
	tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2) AS culprit_tier,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3), c.size) AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	tupleElement(f.owner, 1) AS fix_repository, tupleElement(f.owner, 4) AS fix_repository_id,
	tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	tupleElement(tupleElement(f.owner, 3), 1) AS replaces_repository, tupleElement(tupleElement(f.owner, 3), 2) AS replaces,
	f.first_at AS at
FROM culprits AS f
LEFT JOIN pulls AS c FINAL ON c.repository = f.repository AND c.number = f.chosen
COMMENT 'Escaped bugs, one row per breakage folded from breakage_reports: culprit PR, fix PR (possibly another repository), and finder';

-- The source of an edit is either (repository ID, incident) or both qualified PRs. One insert contains the entire
-- change, including the replacement's own key and fields. Retrying the same request retains its first version.
CREATE TABLE IF NOT EXISTS breakage_overrides (
	request FixedString(64),
	reason Nullable(String),
	written_at DateTime64(9, 'UTC') DEFAULT now64(9),
	source Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32),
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
	replaces_repository Nullable(String),
	replaces Nullable(UInt32),
	at DateTime64(3, 'UTC')
) ENGINE = MergeTree
ORDER BY (source, written_at, request)
COMMENT 'Maintainer corrections and tombstones, written only by the local admin command';

-- Apply both halves of each latest decision together. A correction overrides an ordinary row that uses its
-- destination key, even if that row arrives later. Competing decisions on a key take the latest version.
CREATE OR REPLACE VIEW v_breakages AS
WITH edits AS (
	SELECT *
	FROM (
		SELECT * FROM breakage_overrides ORDER BY written_at, request LIMIT 1 BY request
	)
	ORDER BY written_at DESC, request DESC
	LIMIT 1 BY source
), decisions AS (
	SELECT *, tuple(repository_id, incident, if(incident = '', culprit, 0::UInt32),
		if(incident = '', fix_repository_id, 0::UInt64), if(incident = '', fix, 0::UInt32)) AS destination
	FROM edits
), effects AS (
	SELECT *, source AS key, true AS tombstone FROM decisions WHERE removed OR source != destination
	UNION ALL
	SELECT *, destination AS key, false AS tombstone FROM decisions WHERE NOT removed
), latest AS (
	SELECT * FROM effects ORDER BY written_at DESC, request DESC LIMIT 1 BY key
)
SELECT repository, culprit, culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers,
	fix_repository, fix, incident, found, reviewer, severity, replaces_repository, replaces, at
FROM v_reported_breakages
WHERE (repository_id, incident, if(incident = '', culprit, 0::UInt32),
	if(incident = '', fix_repository_id, 0::UInt64), if(incident = '', fix, 0::UInt32)) NOT IN (SELECT key FROM latest)
UNION ALL
SELECT n.repository AS repository, o.culprit, coalesce(o.culprit_merged, c.merged_at) AS culprit_merged,
	o.culprit_tier, coalesce(o.culprit_size, c.size) AS culprit_size, o.culprit_writers,
	o.culprit_reviewers, f.repository AS fix_repository, o.fix, o.incident, o.found, o.reviewer, o.severity,
	o.replaces_repository, o.replaces, o.at
FROM latest AS o
LEFT JOIN v_breakage_repository_names AS n ON n.repository_id = o.repository_id
LEFT JOIN v_breakage_repository_names AS f ON f.repository_id = o.fix_repository_id
LEFT JOIN pulls AS c FINAL ON c.repository = n.repository AND c.number = o.culprit
WHERE NOT o.tombstone
COMMENT 'Escaped bugs with maintainer corrections applied. Read v_reported_breakages for the original fold.';
