-- Each review run's disputes under its repository's current name, resolved by ID as v_pr_review_rounds resolves rounds,
-- so PR Detail finds a renamed repository's runs.
CREATE OR REPLACE VIEW ui_pr_disputes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT {{repositoryName r.id r.repository}} AS repository,
	r.number AS number, toString(r.head) AS head, r.run AS run, r.tier AS tier, r.outcome AS outcome,
	r.disputes AS disputes, r.ingested_at AS ingested_at
FROM (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_runs FINAL
	-- A run reposted under a renamed repository's new name resolves to the same ID; keep its latest post, then drop it
	-- if that post has no disputes, so an older post's disputes never outlive it.
	ORDER BY ingested_at DESC LIMIT 1 BY id, if(id = 0, repository, ''), number, head, run
) AS r
WHERE r.disputes != '[]'
COMMENT 'Dashboard: each review run''s disputes, under its repository''s current name';

-- Recreate 0028's view using the CLI's closure decision. A reversible dismissal can be advisory,
-- and JSONExtractBool returns false when the ruling omits closed.
CREATE OR REPLACE VIEW ui_tiebreaker_escapes AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
runs AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
), dismissed AS (
	SELECT id, unresolved, repository AS posted, number, toString(head) AS head, run,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		JSONExtractString(d, 'path') AS path, JSONExtractString(d, 'title') AS title,
		JSONExtractString(d, 'peer', 'model') AS peer_model, JSONExtractString(d, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(d, 'ruling', 'reason') AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') = 'dismiss'
		AND JSONExtractBool(d, 'ruling', 'closed')
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, number,
		toNullable(min(landed_at)) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	-- Nullable fields, so a dismissal whose PR has no escape keeps one row of nulls.
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, culprit AS number,
		groupArray((toNullable(at), toNullable(found), toNullable(reviewer), toNullable(fix_repository), nullIf(fix, 0), toNullable(escapes_until))) AS bugs
	FROM v_breakages WHERE culprit != 0 AND at <= now64(3)
	GROUP BY id, unresolved, number
)
SELECT {{repositoryName id posted}} AS repository,
	number, head, run, round_id, finding, seat, raising_model, peer_model, tiebreaker_model, path, title, reason, landed_at,
	toBool(ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)) AS mature,
	tupleElement(bug, 1) AS found_at,
	toBool(mature AND ifNull(found_at <= landed_at + INTERVAL 7 DAY, false)) AS escaped_7d,
	tupleElement(bug, 2) AS found, tupleElement(bug, 3) AS finder_reviewer,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url,
	if(tupleElement(bug, 5) IS NULL OR position(assumeNotNull(tupleElement(bug, 4)), ' ') != 0, NULL,
		concat('https://github.com/', assumeNotNull(tupleElement(bug, 4)), '/pull/', toString(tupleElement(bug, 5)))) AS fix_url
FROM (
	SELECT x.id AS id, x.posted AS posted, x.number AS number, x.head AS head, x.run AS run, x.round_id AS round_id,
		x.finding AS finding, nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model,
		x.peer_model AS peer_model, x.tiebreaker_model AS tiebreaker_model, x.path AS path, x.title AS title,
		x.reason AS reason, l.landed_at AS landed_at,
		arrayFilter(b -> ifNull(l.landed_at <= tupleElement(b, 6), true), e.bugs) AS escapes
	FROM dismissed AS x
	LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
		AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
	LEFT JOIN landed AS l ON l.id = x.id AND l.unresolved = x.unresolved AND l.number = x.number
	LEFT JOIN bugs AS e ON e.id = x.id AND e.unresolved = x.unresolved AND e.number = x.number
) LEFT ARRAY JOIN escapes AS bug
COMMENT 'Dashboard: findings closed by tiebreaker dismissal, each joined to the escaped bugs later found in its PR as inspection candidates';
