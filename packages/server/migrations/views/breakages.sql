-- Keep the first version of a retried request, then the latest distinct decision for each source.
CREATE OR REPLACE VIEW v_latest_breakage_overrides AS
SELECT *
FROM (SELECT * FROM breakage_overrides ORDER BY written_at, request LIMIT 1 BY request)
ORDER BY written_at DESC, request DESC
LIMIT 1 BY source;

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

-- 0023's ui_reviewers with subscription-effective cost alongside API list-price cost.


-- Each breakage report with the repository IDs its names resolve to at `named_at`, unless the report carried them.
-- A report is pending until evidence resolves every repository it names, then admitted only while the App holds its
-- culprit's repository and any fix's under an internal owner. A replaced fix outside them is dropped, not the report.
CREATE OR REPLACE VIEW v_breakage_references AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT admitted FROM v_repository_lookup) AS admitted
SELECT repository, if(r.repository_id != 0, r.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS repository_id,
	incident, sender, fix_repository,
	if(fix = 0, 0, if(r.fix_repository_id != 0, r.fix_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[fix_repository]), 2))) AS fix_repository_id, fix,
	culprit, culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers, found, reviewer, severity,
	replaces_repository,
	if(replaces IS NULL, 0, if(r.replaces_repository_id != 0, r.replaces_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[ifNull(replaces_repository, '')]), 2))) AS replaces_repository_id,
	replaces, at, named_at, ingested_at,
	(r.repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[repository]))) > 1)
		OR (fix != 0 AND r.fix_repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[fix_repository]))) > 1)
		OR (replaces IS NOT NULL AND r.replaces_repository_id = 0
			AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[ifNull(replaces_repository, '')]))) > 1) AS ambiguous,
	multiIf(repository_id = 0 OR (fix != 0 AND fix_repository_id = 0), 'pending',
		has(admitted, repository_id) AND (fix = 0 OR has(admitted, fix_repository_id)), 'admitted', 'excluded') AS state,
	replaces IS NOT NULL AND has(admitted, replaces_repository_id) AS replaces_admitted
FROM breakage_reports AS r FINAL
COMMENT 'Each breakage report with its resolved repository IDs: state is pending, admitted or excluded; ambiguous marks a name more than one repository went by';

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

-- A fix can open before its culprit lands, so a bug escapes any landing up to its fix's own, not only up to its report.
-- Hosts, the queue and GitHub keep separate clocks, so `escapes_until` allows the five minutes ingest accepts of skew.
CREATE OR REPLACE VIEW v_breakages AS
SELECT b.*, greatest(b.at, l.landed_at) + INTERVAL 5 MINUTE AS escapes_until
FROM v_folded_breakages(corrected = true) AS b
LEFT JOIN (SELECT repository_id, number, landed_at FROM v_landed WHERE repository_id != 0) AS l
	ON l.repository_id = b.fix_repository_id AND l.number = b.fix
COMMENT 'Escaped bugs folded from admitted breakage reports and maintainer decisions, by repository ID; a culprit that landed after `escapes_until` cannot have caused its bug';

-- ClickHouse plans a view again at each reference but a scalar subquery once per query, however deeply views nest it.
-- Folding breakages is the costliest of them to plan, so views needing only their keys read v_breakage_links.
CREATE OR REPLACE VIEW v_breakage_lookup AS
SELECT groupArray((repository_id, culprit, fix_repository_id, fix, at, escapes_until)) AS links FROM v_breakages
COMMENT 'One row: the culprit, fix, time and latest culprit landing of every escaped bug in v_breakages';

CREATE OR REPLACE VIEW v_breakage_links AS
SELECT tupleElement(link, 1) AS repository_id, tupleElement(link, 2) AS culprit, tupleElement(link, 3) AS fix_repository_id,
	tupleElement(link, 4) AS fix, tupleElement(link, 5) AS at, tupleElement(link, 6) AS escapes_until
FROM (SELECT arrayJoin((SELECT links FROM v_breakage_lookup)) AS link)
COMMENT 'The culprit, fix, time and latest culprit landing of each escaped bug in v_breakages, folded once per query however many views read it';

CREATE OR REPLACE VIEW v_reported_breakages AS
SELECT * FROM v_folded_breakages(corrected = false)
COMMENT 'Admitted breakage reports folded by repository ID before maintainer decisions';

-- 0023's culprit rates, with a landed head's tier from v_pr_review_coverage so a queue-moved branch keeps its tier.
CREATE OR REPLACE VIEW ui_culprits AS
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT c.repository AS repository, c.landed_at AS at, nullIf(nullIf(w.model, ''), 'unknown') AS model, c.tier AS risk_tier,
		(c.repository_id, c.number) IN (SELECT repository_id, culprit FROM v_breakage_links WHERE at <= now64(3)) AS culprit
	FROM v_pr_review_coverage AS c
	LEFT JOIN v_pr_writers AS w ON w.id = c.repository_id AND w.unresolved = c.unresolved AND w.number = c.number
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: landed and culprit PRs per window, repository, the one model that wrote most of each, and passing review tier';

-- Escaped bugs with their culprit's writers and reviewers (as its PR body recorded them and as sessions and review
-- rounds observed them), their finder, and their fix, which may be in another repository, each joined by repository ID.
CREATE OR REPLACE VIEW v_escaped_bugs AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	-- Each writing session's writer is the model it spent most on, else its routing's pick. A helper model it also ran
	-- wrote nothing of its own, nor did an unrouted sub-agent of another session writing the same PR.
	writers AS (
		SELECT id, number, groupUniqArray(CAST((harness, assumeNotNull(tupleElement(writer, 1)), ifNull(tupleElement(writer, 2), 'unknown')), 'Tuple(harness String, model String, effort String)')) AS writers
		FROM (
			SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
				number, harness, model,
				arraySort(m -> (-tupleElement(m, 'cost'), tupleElement(m, 'model'), tupleElement(m, 'effort')),
					arrayFilter(m -> tupleElement(m, 'model') IS NOT NULL, models)) AS ran,
				if(empty(ran), (model, effort), (tupleElement(ran[1], 'model'), tupleElement(ran[1], 'effort'))) AS writer,
				has(groupArrayArray(arrayMap(x -> (harness, x), snapshots)) OVER (PARTITION BY id, number), (harness, ifNull(parent, ''))) AS nested
			FROM v_sessions ARRAY JOIN pulls AS number
			WHERE hasAny(roles, ['implementing', 'iterating'])
		)
		WHERE id != 0 AND tupleElement(writer, 1) IS NOT NULL AND NOT (nested AND model IS NULL)
		GROUP BY id, number
	),
	-- The queue closes some PRs it lands, which GitHub gives no merge time.
	landings AS (
		SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0
	),
	reviewers AS (
		SELECT id, number,
			groupUniqArrayIf(CAST((harness, model, effort), 'Tuple(harness String, model String, effort String)'), seat != 'shadow') AS reviewers
		FROM v_review_rounds
		GROUP BY id, number
	),
	fix_spend AS (
		SELECT repository_id, number, sum(cost) AS cost FROM v_session_pulls WHERE repository_id != 0
		GROUP BY repository_id, number
	)
SELECT
	b.repository AS culprit_repository, b.repository_id AS culprit_repository_id, nullIf(b.culprit, 0) AS culprit,
	nullIf(c.title, '') AS culprit_title, nullIf(c.author, '') AS culprit_author, b.culprit_merged AS culprit_merged,
	b.culprit_tier AS culprit_tier, b.culprit_size AS culprit_size, b.culprit_writers AS recorded_writers,
	b.culprit_reviewers AS recorded_reviewers, w.writers AS session_writers, r.reviewers AS round_reviewers,
	b.fix_repository AS fix_repository, b.fix_repository_id AS fix_repository_id, nullIf(b.fix, 0) AS fix,
	nullIf(b.incident, '') AS incident, b.found AS found, b.reviewer AS finder_reviewer, b.severity AS severity,
	b.replaces_repository AS replaces_repository, b.replaces_repository_id AS replaces_repository_id,
	b.replaces AS replaces, b.at AS found_at,
	dateDiff('second', coalesce(b.culprit_merged, l.landed_at), b.at) / 86400 AS days_to_find,
	if(b.fix = 0, NULL, s.cost) AS fix_cost,
	toBool(b.fix != 0 AND b.fix_repository_id != b.repository_id) AS cross_repository
FROM v_breakages AS b
LEFT JOIN v_pulls AS c ON c.repository_id = b.repository_id AND c.number = b.culprit
LEFT JOIN writers AS w ON w.id = b.repository_id AND w.number = b.culprit
LEFT JOIN reviewers AS r ON r.id = b.repository_id AND r.number = b.culprit
LEFT JOIN landings AS l ON l.repository_id = b.repository_id AND l.number = b.culprit
LEFT JOIN fix_spend AS s ON s.repository_id = b.fix_repository_id AND s.number = b.fix
COMMENT 'Breakages joined to culprit writers/reviewers (recorded and observed), finder, and fix, by repository ID';

-- Reads v_breakages rather than v_escaped_bugs, whose writer, reviewer and fix-spend joins it shows nothing of.
CREATE OR REPLACE VIEW ui_bugs AS
SELECT days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	if(position(culprit_repository, ' ') = 0, concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)), NULL)
		AS culprit_url,
	if(position(fix_repository, ' ') = 0, concat('https://github.com/', fix_repository, '/pull/', toString(fix)), NULL) AS fix_url
FROM (
	SELECT b.repository AS culprit_repository, b.at AS found_at, b.escapes_until AS escapes_until, nullIf(b.incident, '') AS incident,
		nullIf(c.title, '') AS culprit_title, b.found AS found, b.reviewer AS finder_reviewer, b.culprit_tier AS culprit_tier,
		nullIf(b.culprit, 0) AS culprit, b.fix_repository AS fix_repository, nullIf(b.fix, 0) AS fix,
		coalesce(l.landed_at, b.culprit_merged) AS culprit_landed
	FROM v_breakages AS b
	LEFT JOIN v_pulls AS c ON c.repository_id = b.repository_id AND c.number = b.culprit
	LEFT JOIN (SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0) AS l
		ON l.repository_id = b.repository_id AND l.number = b.culprit
) ARRAY JOIN [0, 1, 7, 30] AS days
WHERE found_at <= now64(3) AND (days = 0 OR found_at >= now64(3) - toIntervalDay(days))
	AND (culprit_landed IS NULL OR culprit_landed <= escapes_until)
COMMENT 'Dashboard: escaped bugs per window (0 is lifetime) and culprit repository';
