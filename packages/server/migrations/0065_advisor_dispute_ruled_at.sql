-- Fresh advisor-accepted rounds upload with `outcome = 'findings accepted'` and `accepted_by = 'advisor'`.
-- Preserve the original ruling timestamp for closed dismissals in those rounds instead of `NULL`, taking the
-- earliest verified upload from `verified_review_runs` (which keeps each status distinct, so same-head advisor
-- replays cannot overwrite the original `named_at` with the replay time) before falling back to `v_review_runs`,
-- while continuing to exclude maintainer `--accept` replays.
CREATE OR REPLACE VIEW v_dispute_rulings AS
WITH RECURSIVE (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT aliases FROM v_alias_lookup) AS aliases,
-- Replacing a PR reposts the same session's rounds. Attribute each ruling to its first surviving PR.
disputes AS (
	SELECT id, unresolved, round_id, finding, non_accepted_at, advisor_at, first.1 AS posted, first.2 AS number,
		JSONExtractString(first.3, 'path') AS path, JSONExtractString(first.3, 'title') AS title,
		nullIf(JSONExtractString(first.3, 'peer', 'harness'), '') AS peer_harness,
		nullIf(JSONExtractString(first.3, 'peer', 'model'), '') AS peer_model,
		JSONExtractString(first.3, 'ruling', 'harness') AS tiebreaker_harness,
		JSONExtractString(first.3, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(first.3, 'ruling', 'verdict') AS verdict,
		JSONExtractBool(first.3, 'ruling', 'closed') AS closed,
		JSONExtractBool(first.3, 'ruling', 'irreversible') AS irreversible,
		JSONExtractString(first.3, 'ruling', 'reason') AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM (
		SELECT id, unresolved, JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
			argMin((repository, number, d), (named_at, number)) AS first,
			minOrNullIf(named_at, outcome != 'findings accepted') AS non_accepted_at,
			minOrNullIf(named_at, outcome = 'findings accepted' AND ifNull(accepted_by, '') = 'advisor') AS advisor_at
		FROM v_review_runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
		WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') IN ('dismiss', 'uphold')
		GROUP BY id, unresolved, round_id, finding
	)
),
-- `review_runs` replaces a same-head replay in place, losing the first upload's `named_at`.
-- `verified_review_runs` keys by `review_status` and `outcome`, preserving the earliest attested ruling time
-- across replays (advisor-accepted runs carry a non-null `review_order`, while maintainer `--accept` runs do not).
verified_disputes AS (
	SELECT repository_id AS id, '' AS unresolved,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		minOrNull(named_at) AS first_at
	FROM verified_review_runs FINAL ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE repository_id != 0 AND disputes != '[]'
		AND JSONExtractString(d, 'ruling', 'verdict') IN ('dismiss', 'uphold')
		AND (outcome != 'findings accepted' OR review_order IS NOT NULL)
	GROUP BY id, unresolved, round_id, finding
),
-- A rename can split a chain across names. Resolve each edge through its own source round.
-- Keep posts under both names when the same round was reposted after the rename.
posted_rounds AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_rounds FINAL
),
carries AS (
	SELECT DISTINCT r.id AS id, r.unresolved AS unresolved,
		concat(s.harness, ':', s.session, ':', toString(s.round)) AS round_id, s.finding AS finding,
		assumeNotNull(s.carried_round) AS to_round, assumeNotNull(s.carried_finding) AS to_finding,
		(r.id, r.unresolved, to_round, to_finding) IN (SELECT id, unresolved, round_id, finding FROM disputes) AS disputed
	FROM finding_supersessions AS s FINAL
	INNER JOIN posted_rounds AS r ON (r.repository, r.number, r.harness, r.session, r.round)
		= (s.repository, s.number, s.harness, s.session, s.round)
	WHERE s.carried_round IS NOT NULL
),
-- Walk back from verified deferrals and from the predecessors of fresh disputes.
-- Each walk stops at the nearest dispute, which starts its own walk for earlier links.
events AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, toNullable(named_at) AS accepted_at,
		accepted_by,
		concat(harness, ':', session, ':', toString(round)) AS round_id, finding
	FROM finding_acceptances FINAL
	UNION ALL
	SELECT id, unresolved, NULL, '', round_id, finding FROM carries WHERE disputed
),
traced AS (
	SELECT *, [(round_id, finding)] AS trail FROM events
	UNION ALL
	SELECT c.id, c.unresolved, c.accepted_at, c.accepted_by, e.round_id, e.finding, arrayPushBack(c.trail, (e.round_id, e.finding))
	FROM traced AS c
	INNER JOIN carries AS e ON e.id = c.id AND e.unresolved = c.unresolved
		AND e.to_round = c.round_id AND e.to_finding = c.finding
	WHERE NOT e.disputed AND NOT has(c.trail, (e.round_id, e.finding))
),
resolutions AS (
	SELECT id, unresolved, round_id, finding, max(isNull(accepted_at)) AS superseded, min(accepted_at) AS deferred_at,
		if(has(groupArrayIf(accepted_by, accepted_at IS NOT NULL), 'maintainer'), 'maintainer',
			argMinIf(accepted_by, accepted_at, accepted_at IS NOT NULL)) AS deferred_by
	FROM traced GROUP BY id, unresolved, round_id, finding
),
-- The writer ui_writer_pulls names from per-model spend, so the routing and dispute views agree on a PR's writer.
writers AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, (harness, model, effort) AS writer
	FROM ui_writer_pulls
)
SELECT multiIf(x.id = 0, x.posted, mapContains(names, x.id), names[x.id],
		holders[x.posted] IN (0, x.id), x.posted, concat(x.posted, ' (id ', toString(x.id), ')')) AS repository,
	x.id AS repository_id, x.number AS number, x.round_id AS round_id, x.finding AS finding, x.path AS path, x.title AS title,
	multiIf(a.superseded, 'superseded', x.closed, 'tiebreaker',
		a.deferred_at IS NOT NULL, if(a.deferred_by = 'advisor', 'advisor', 'maintainer'),
		x.verdict = 'uphold', 'tiebreaker',
		'handed-back') AS ruled_by,
	multiIf(ruled_by IN ('handed-back', 'superseded'), NULL, ruled_by = 'tiebreaker' AND x.verdict = 'uphold', 'reviewer', 'refuter') AS sided_with,
	multiIf(
		ruled_by = 'tiebreaker',
			coalesce(
				if(x.non_accepted_at IS NOT NULL AND v.first_at IS NOT NULL,
					toNullable(least(assumeNotNull(x.non_accepted_at), assumeNotNull(v.first_at))),
					coalesce(x.non_accepted_at, v.first_at)),
				x.advisor_at),
		ruled_by IN ('maintainer', 'advisor'), a.deferred_at,
		NULL) AS ruled_at,
	x.round_harness AS round_harness, x.round_session AS round_session, x.round_number AS round_number,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, nullIf(rr.effort, '') AS raising_effort,
	x.peer_harness AS peer_harness, x.peer_model AS peer_model,
	x.tiebreaker_harness AS tiebreaker_harness, x.tiebreaker_model AS tiebreaker_model, x.verdict AS tiebreaker_verdict,
	toBool(x.closed) AS tiebreaker_closed, toBool(x.irreversible) AS irreversible, x.reason AS tiebreaker_reason,
	nullIf(tupleElement(w.writer, 1), '') AS writer_harness, nullIf(tupleElement(w.writer, 2), '') AS writer_model,
	nullIf(tupleElement(w.writer, 3), '') AS writer_effort
FROM disputes AS x
LEFT JOIN verified_disputes AS v ON (v.id, v.unresolved, v.round_id, v.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
LEFT JOIN resolutions AS a ON (a.id, a.unresolved, a.round_id, a.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
	AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
LEFT JOIN writers AS w ON w.id = x.id AND w.unresolved = x.unresolved AND w.number = x.number
COMMENT 'Each tiebreaker-ruled dispute once: who settled it (tiebreaker, maintainer, advisor, handed-back, or superseded), the side taken (reviewer, or refuter: the writer or peer), its round, seats and writer';
