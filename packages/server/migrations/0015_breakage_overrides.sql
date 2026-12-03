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
	at SimpleAggregateFunction(min, DateTime64(3, 'UTC')),
	last_at SimpleAggregateFunction(max, DateTime64(3, 'UTC'))
) ENGINE = AggregatingMergeTree
ORDER BY (repository, repository_id)
COMMENT 'First and last archive or signed webhook evidence for each repository name and ID';

CREATE OR REPLACE VIEW v_breakage_repository_names AS
SELECT repository_id, argMax(repository, (last_at, repository)) AS repository
FROM breakage_repository_names FINAL
GROUP BY repository_id;

-- The first owner accounts for earlier reports of that name. A different name for the ID or a new owner for the
-- name ends the interval. If an earlier name returns, stop at the intervening name's last observation: the
-- compact evidence cannot date the return more closely. Explicit IDs still identify observations outside these bounds.
CREATE OR REPLACE VIEW v_breakage_name_intervals AS
WITH aliases AS (
	SELECT repository, repository_id, at, last_at,
		leadInFrame(at) OVER (PARTITION BY repository_id ORDER BY at, repository
			ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS next_name,
		max(last_at) OVER (PARTITION BY repository_id ORDER BY at, repository
			ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS earlier_name_seen,
		count() OVER (PARTITION BY repository_id, at) AS names_at_start
	FROM breakage_repository_names FINAL
), owners AS (
	SELECT repository, at, if(count() = 1 AND max(names_at_start) = 1, any(repository_id), 0) AS repository_id,
		min(least(nullIf(next_name, 0), if(earlier_name_seen > last_at, last_at + INTERVAL 1 MILLISECOND, NULL))) AS renamed_at
	FROM aliases GROUP BY repository, at
)
SELECT repository, repository_id,
	if(row_number() OVER (PARTITION BY repository ORDER BY at) = 1, toDateTime64(0, 3, 'UTC'), at) AS starts_at,
	renamed_at,
	leadInFrame(at) OVER (PARTITION BY repository ORDER BY at
		ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS reused_at
FROM owners;

CREATE OR REPLACE VIEW v_identified_breakage_reports AS
WITH signed_lines AS (
	SELECT repository, incident, fix_repository, fix, culprit, at,
		if(uniqExact(fix_repository_id) = 1, any(fix_repository_id), 0) AS verified_fix_id
	FROM breakage_reports FINAL
	WHERE sender = 0 AND identity_at IS NOT NULL AND fix_repository_id != 0
	GROUP BY repository, incident, fix_repository, fix, culprit, at
), identified AS (
	SELECT r.repository AS repository, r.fix_repository AS fix_repository,
		r.incident AS incident, r.fix AS fix, r.culprit AS culprit, r.at AS at,
		r.* EXCEPT (repository, fix_repository, repository_id, fix_repository_id, incident, fix, culprit, at),
		if(r.repository_id != 0, r.repository_id,
			if((c.renamed_at IS NULL OR evidence_at < c.renamed_at) AND (c.reused_at = 0 OR evidence_at < c.reused_at),
				c.repository_id, 0)) AS repository_id,
		if((f.renamed_at IS NULL OR evidence_at < f.renamed_at) AND (f.reused_at = 0 OR evidence_at < f.reused_at),
			f.repository_id, 0) AS inferred_fix_id,
		-- The signed copy anchors the exact old report, including the fix's opening time and original line.
		if(r.sender = 0, if(r.identity_at IS NOT NULL, r.fix_repository_id,
			if(r.fix_repository_id IN (0, s.verified_fix_id), s.verified_fix_id, 0)), 0) AS signed_fix_id,
		coalesce(nullIf(r.fix_repository_id, 0), nullIf(signed_fix_id, 0), inferred_fix_id) AS fix_repository_id,
		coalesce(r.identity_at, r.at) AS evidence_at
	FROM breakage_reports AS r FINAL
	ASOF LEFT JOIN v_breakage_name_intervals AS c ON c.repository = r.repository AND c.starts_at <= coalesce(r.identity_at, r.at)
	ASOF LEFT JOIN v_breakage_name_intervals AS f ON f.repository = r.fix_repository AND f.starts_at <= coalesce(r.identity_at, r.at)
	LEFT ANY JOIN signed_lines AS s ON (s.repository, s.incident, s.fix_repository, s.fix, s.culprit, s.at)
		= (r.repository, r.incident, r.fix_repository, r.fix, r.culprit, r.at)
)
SELECT *,
	arrayConcat(
		if(repository_id != 0 AND incident != '', [((repository_id, incident, 0::UInt32, 0::UInt64, 0::UInt32, ''), false)], []),
		if(repository_id != 0 AND culprit != 0 AND fix_repository_id != 0 AND fix != 0,
			arrayConcat([((repository_id, '', culprit, fix_repository_id, fix, ''), false)],
				if(incident = '', [((repository_id, '', culprit, fix_repository_id, fix, ''), true)], [])), []),
		if(signed_fix_id != 0, [((0::UInt64, incident, culprit, signed_fix_id, fix, repository), false)], [])
	) AS keys
FROM identified;

-- One insert records the source, the replacement, and any bare pair that belonged to the original incident.
-- Retrying the same request retains its first version.
CREATE TABLE IF NOT EXISTS breakage_overrides (
	request FixedString(64),
	reason Nullable(String),
	written_at DateTime64(9, 'UTC') DEFAULT now64(9),
	source Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32, original_repository String),
	destination Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32, original_repository String),
	covered_pair Tuple(repository_id UInt64, incident String, culprit UInt32, fix_repository_id UInt64, fix UInt32, original_repository String),
	removed Bool,
	repository String,
	repository_id UInt64,
	incident String,
	culprit UInt32,
	fix_repository String,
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

CREATE OR REPLACE VIEW v_latest_breakage_overrides AS
SELECT *
FROM (SELECT * FROM breakage_overrides ORDER BY written_at, request LIMIT 1 BY request)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY source;

-- The latest effect owns each scope. A pair scope covers explicit reports of that pair even if they name an incident.
-- An incident also covers the bare pair it absorbed, without suppressing other named incidents with that pair.
CREATE OR REPLACE VIEW v_breakage_override_effects AS
SELECT *
FROM (
	SELECT *, (source, false) AS key, false AS replacement
	FROM v_latest_breakage_overrides WHERE removed OR source != destination
	UNION ALL
	SELECT *, (destination, false) AS key, true AS replacement
	FROM v_latest_breakage_overrides WHERE NOT removed
	UNION ALL
	SELECT *, (covered_pair, true) AS key, false AS replacement
	FROM v_latest_breakage_overrides WHERE covered_pair.1 != 0
)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY key;

-- Each breakage once: a named incident by its repository and incident, else by its culprit and fix. Each field comes from
-- the latest report naming one, a merged fix's own line before any host's. Reports order by when their fix landed (its
-- merge, else its close for a fix the merge queue landed), else when they observed it, then a host's later post first,
-- then by sender, fix, culprit and observation: only hosts' revisions of an observation depend on arrival.
-- The fix and its replacement come as a pair, the culprit's record from the latest reports of the chosen culprit that
-- hold each part, else its PR, and the breakage keeps when it was first observed. A report naming no incident joins the
-- incident whose chosen culprit and fix it names, adding to that row rather than repeating it.
CREATE OR REPLACE VIEW v_folded_breakages AS
WITH inputs AS (
	SELECT repository, repository_id, incident, fix_repository, fix_repository_id, fix, culprit, found, reviewer,
		severity, at, replaces_repository, replaces, culprit_merged, culprit_tier, culprit_size, culprit_writers,
		culprit_reviewers, sender, ingested_at, toDateTime64(0, 9, 'UTC') AS corrected_at
	FROM v_identified_breakage_reports
	WHERE NOT {corrected:Bool} OR NOT arrayExists(key -> key IN (SELECT key FROM v_breakage_override_effects), keys)
	UNION ALL
	SELECT repository, repository_id, incident, fix_repository, fix_repository_id, fix, culprit, found, reviewer,
		severity, at, replaces_repository, replaces, culprit_merged, culprit_tier, culprit_size, culprit_writers,
		culprit_reviewers, 0::UInt64, toDateTime64(0, 3, 'UTC'), written_at
	FROM v_breakage_override_effects
	WHERE {corrected:Bool} AND replacement
),
	reports AS (
		SELECT r.repository AS repository, r.incident AS incident, r.fix_repository AS fix_repository, r.fix AS fix,
			r.culprit AS culprit, r.repository_id AS repository_id, r.fix_repository_id AS fix_repository_id,
			r.corrected_at != 0 AS corrected, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			(r.replaces_repository, r.replaces) AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.corrected_at, r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at),
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.sender, r.fix_repository, r.fix, r.culprit, r.at) AS rank
		FROM inputs AS r
		LEFT JOIN pulls AS p FINAL ON p.repository = r.fix_repository AND p.number = r.fix
	),
	-- Each incident's chosen culprit and fix from its own reports, and the first incident to choose each pair.
	choices AS (
		SELECT repository, repository_id, incident, argMaxIf(culprit, rank, corrected OR culprit != 0) AS choice,
			argMaxIf((fix_repository, fix, fix_repository_id), rank, corrected OR fix != 0) AS pair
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
		SELECT r.repository AS repository, if(r.incident = '', q.first_incident, r.incident) AS incident,
			r.fix_repository AS fix_repository, r.fix AS fix, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer,
			r.repository_id AS repository_id, r.fix_repository_id AS fix_repository_id, r.corrected AS corrected,
			r.severity AS severity, r.at AS at, r.replacement AS replacement, r.record AS record, r.rank AS rank
		FROM reports AS r
		LEFT JOIN pairs AS q ON q.repository = r.repository AND q.repository_id = r.repository_id AND q.culprit = r.culprit
			AND q.fix_repository = r.fix_repository AND q.fix = r.fix AND q.fix_repository_id = r.fix_repository_id
	),
	folded AS (
		SELECT repository, repository_id, incident,
			argMaxIf((fix_repository, fix, replacement, fix_repository_id), rank, corrected OR fix != 0) AS owner,
			argMaxIf(culprit, rank, corrected OR culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, corrected OR found IS NOT NULL) AS finder,
			tupleElement(argMaxIf(tuple(severity), rank, corrected OR severity IS NOT NULL), 1) AS latest_severity,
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
	f.repository AS repository, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at) AS culprit_merged,
	tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2) AS culprit_tier,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3), c.size) AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	tupleElement(f.owner, 1) AS fix_repository, tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	tupleElement(tupleElement(f.owner, 3), 1) AS replaces_repository, tupleElement(tupleElement(f.owner, 3), 2) AS replaces,
	f.first_at AS at, f.repository_id AS repository_id,
	tupleElement(f.owner, 4) AS fix_repository_id
FROM culprits AS f
LEFT JOIN pulls AS c FINAL ON c.repository = f.repository AND c.number = f.chosen;

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Original indexed breakages with their evidenced repository IDs, before maintainer decisions';

CREATE OR REPLACE VIEW v_breakages AS
SELECT * EXCEPT (repository_id, fix_repository_id) FROM v_folded_breakages(corrected = true)
COMMENT 'Escaped bugs from breakage reports with maintainer decisions applied before folding';
