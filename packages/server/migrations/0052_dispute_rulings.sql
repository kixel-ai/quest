ALTER TABLE finding_supersessions
	ADD COLUMN IF NOT EXISTS carried_round Nullable(String) COMMENT 'The round, as `harness:session:round`, of the finding on the same PR a later round carried this one into; null where none carried it, or its post predates carriers.' AFTER reason,
	ADD COLUMN IF NOT EXISTS carried_finding Nullable(UInt16) COMMENT 'The carrying finding''s place in carried_round, from 1; null exactly when carried_round is.' AFTER carried_round;

-- Each disputed finding a tiebreaker ruled on, once, by the ruling that settled it. An upheld finding or a closed
-- dismissal is the tiebreaker's ruling. A dismissal it could not close (a high finding or a redesign flag) is handed
-- back, and the maintainer rules on it only through an attested `quest review --accept` that defers that very finding,
-- or the finding a later round carried it into, as each supersession names its carrier. The user's own pick attests it,
-- and the stored run proves it: `quest review` posts an acceptance only after its interim status names it, and the run
-- stores that status, so an acceptance stored without one attests nothing. The later GitHub success gates landing, not
-- the ruling, so a missed or superseded success still counts. The acceptance reposts every dispute its first seat
-- carried, even ones fixed since, so only the finding-level deferral says which it accepted. The tiebreaker's ruling
-- stays as context. Until then it is `handed-back`. An acceptance reposting a run under its key replaces it, so a ruling
-- no other copy still holds has an unknown (null) `ruled_at`.
CREATE OR REPLACE VIEW v_dispute_rulings AS
WITH RECURSIVE (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
copies AS (
	SELECT id, unresolved, repository AS posted, number, outcome = 'findings accepted' AND review_status IS NOT NULL AS attested,
		outcome, ingested_at,
		JSONExtractString(d, 'roundId') AS round_id, toUInt16(JSONExtractUInt(d, 'finding')) AS finding,
		JSONExtractString(d, 'path') AS path, JSONExtractString(d, 'title') AS title,
		nullIf(JSONExtractString(d, 'peer', 'harness'), '') AS peer_harness,
		nullIf(JSONExtractString(d, 'peer', 'model'), '') AS peer_model,
		JSONExtractString(d, 'ruling', 'harness') AS tiebreaker_harness,
		JSONExtractString(d, 'ruling', 'model') AS tiebreaker_model,
		JSONExtractString(d, 'ruling', 'verdict') AS verdict,
		JSONExtractBool(d, 'ruling', 'closed') AS closed,
		JSONExtractBool(d, 'ruling', 'irreversible') AS irreversible,
		JSONExtractString(d, 'ruling', 'reason') AS reason
	FROM v_review_runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
	WHERE disputes != '[]' AND verdict IN ('dismiss', 'uphold')
),
-- Every copy of a dispute carries the same ruling, so the first posted one stands for them all.
disputes AS (
	SELECT id, unresolved, number, round_id, finding, tiebroken_at, accepted_at, accepted,
		tupleElement(first, 1) AS posted, tupleElement(first, 2) AS path, tupleElement(first, 3) AS title,
		tupleElement(first, 4) AS peer_harness, tupleElement(first, 5) AS peer_model,
		tupleElement(first, 6) AS tiebreaker_harness, tupleElement(first, 7) AS tiebreaker_model,
		tupleElement(first, 8) AS verdict, tupleElement(first, 9) AS closed, tupleElement(first, 10) AS irreversible,
		tupleElement(first, 11) AS reason,
		extract(round_id, '^([^:]*):') AS round_harness, extract(round_id, '^[^:]*:(.*):[0-9]+$') AS round_session,
		toUInt16OrZero(extract(round_id, ':([0-9]+)$')) AS round_number
	FROM (
		SELECT id, unresolved, number, round_id, finding,
			argMin((posted, path, title, peer_harness, peer_model, tiebreaker_harness, tiebreaker_model, verdict, closed,
				irreversible, reason), ingested_at) AS first,
			if(countIf(outcome != 'findings accepted') > 0, minIf(ingested_at, outcome != 'findings accepted'), NULL)
				AS tiebroken_at,
			minIf(ingested_at, attested) AS accepted_at,
			countIf(attested) > 0 AS accepted
		FROM copies GROUP BY id, unresolved, number, round_id, finding
	)
),
-- Supersessions are posted under the name their rounds were, as the dispute's run was, so they key by that name.
carries AS (
	SELECT repository, number, concat(harness, ':', session, ':', toString(round)) AS round_id, finding,
		assumeNotNull(carried_round) AS to_round, assumeNotNull(carried_finding) AS to_finding
	FROM finding_supersessions FINAL WHERE carried_round IS NOT NULL
),
-- Each disputed finding, and each finding later rounds carried it into, stopping at a cycle.
carriers AS (
	SELECT id, unresolved, posted, number, round_id AS origin, finding AS origin_finding, round_id, finding,
		[(round_id, finding)] AS trail
	FROM disputes
	UNION ALL
	SELECT c.id, c.unresolved, c.posted, c.number, c.origin, c.origin_finding, e.to_round, e.to_finding,
		arrayPushBack(c.trail, (e.to_round, e.to_finding))
	FROM carriers AS c
	INNER JOIN carries AS e ON e.repository = c.posted AND e.number = c.number AND e.round_id = c.round_id
		AND e.finding = c.finding
	WHERE NOT has(c.trail, (e.to_round, e.to_finding))
),
deferred AS (
	SELECT DISTINCT c.id, c.unresolved, c.number, c.origin, c.origin_finding
	FROM carriers AS c
	INNER JOIN v_finding_outcomes AS o ON o.id = c.id AND o.unresolved = c.unresolved AND o.number = c.number
		AND concat(o.harness, ':', o.session, ':', toString(o.round)) = c.round_id AND o.finding = c.finding
	WHERE o.outcome = 'deferred'
),
-- The writer ui_writer_pulls names from per-model spend, so the routing and dispute views agree on a PR's writer.
writers AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, (harness, model, effort) AS writer
	FROM ui_writer_pulls
)
SELECT multiIf(x.id = 0, x.posted, mapContains(names, x.id), names[x.id],
		holders[x.posted] IN (0, x.id), x.posted, concat(x.posted, ' (id ', toString(x.id), ')')) AS repository,
	x.id AS repository_id, x.number AS number, x.round_id AS round_id, x.finding AS finding, x.path AS path, x.title AS title,
	multiIf(x.verdict = 'uphold' OR x.closed, 'tiebreaker',
		x.accepted AND (x.id, x.unresolved, x.number, x.round_id, x.finding) IN (SELECT * FROM deferred), 'maintainer',
		'handed-back') AS ruled_by,
	multiIf(ruled_by = 'handed-back', NULL, x.verdict = 'uphold', 'reviewer', 'refuter') AS sided_with,
	if(ruled_by = 'maintainer', x.accepted_at, x.tiebroken_at) AS ruled_at,
	x.round_harness AS round_harness, x.round_session AS round_session, x.round_number AS round_number,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, nullIf(rr.effort, '') AS raising_effort,
	x.peer_harness AS peer_harness, x.peer_model AS peer_model,
	x.tiebreaker_harness AS tiebreaker_harness, x.tiebreaker_model AS tiebreaker_model, x.verdict AS tiebreaker_verdict,
	toBool(x.closed) AS tiebreaker_closed, toBool(x.irreversible) AS irreversible, x.reason AS tiebreaker_reason,
	nullIf(tupleElement(w.writer, 1), '') AS writer_harness, nullIf(tupleElement(w.writer, 2), '') AS writer_model,
	nullIf(tupleElement(w.writer, 3), '') AS writer_effort
FROM disputes AS x
LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
	AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
LEFT JOIN writers AS w ON w.id = x.id AND w.unresolved = x.unresolved AND w.number = x.number
COMMENT 'Each tiebreaker-ruled dispute once: who settled it (tiebreaker, maintainer, or still handed-back), the side taken (reviewer, or refuter: the writer or peer), its round, seats and writer';

-- Sum the counts before computing rates across seats or models.
CREATE OR REPLACE VIEW v_dispute_win_rates AS
WITH 1.96 AS z, reviewer_wins / rulings AS p,
	z * sqrt(p * (1 - p) / rulings + z * z / (4 * rulings * rulings)) AS spread
SELECT seat, raising_model, count() AS rulings, countIf(sided_with = 'reviewer') AS reviewer_wins,
	countIf(sided_with = 'refuter') AS refuter_wins,
	countIf(ruled_by = 'tiebreaker') AS tiebreaker_rulings, countIf(ruled_by = 'maintainer') AS maintainer_rulings,
	100 * p AS reviewer_win_pct,
	100 * (p + z * z / (2 * rulings) - spread) / (1 + z * z / rulings) AS reviewer_win_low_pct,
	100 * (p + z * z / (2 * rulings) + spread) / (1 + z * z / rulings) AS reviewer_win_high_pct
FROM v_dispute_rulings
WHERE ruled_by != 'handed-back'
GROUP BY seat, raising_model
COMMENT 'Lifetime settled dispute rulings per raising seat and model: how often the ruling sided with the raising reviewer, with its 95% Wilson interval';
