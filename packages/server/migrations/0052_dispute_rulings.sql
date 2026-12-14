ALTER TABLE finding_supersessions
	ADD COLUMN IF NOT EXISTS carried_round Nullable(String) COMMENT 'The round, as `harness:session:round`, of the finding on the same PR a later round carried this one into; null where none carried it, or its post predates carriers.' AFTER reason,
	ADD COLUMN IF NOT EXISTS carried_finding Nullable(UInt16) COMMENT 'The carrying finding''s place in carried_round, from 1; null exactly when carried_round is.' AFTER carried_round;

-- A later fix replaces a deferred verdict. Keep each acceptance independently, matched to its
-- reviewed rounds at ingest, before another upload can replace the run or any of its findings.
CREATE TABLE IF NOT EXISTS finding_acceptances (
	repository LowCardinality(String), repository_id UInt64, number UInt32,
	harness LowCardinality(String), session String, round UInt16, finding UInt16,
	named_at DateTime64(3, 'UTC'), ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository, number, harness, session, round, finding, named_at)
COMMENT 'Findings deferred in a status-attested review upload, including those since fixed';

-- Recover surviving evidence from before this migration. Match the exact run through its
-- round, including for a moved acceptance with one reviewed run and a status-bearing carry.
INSERT INTO finding_acceptances
WITH accepted AS (
	SELECT *, countIf(carried_from IS NULL) OVER upload AS reviewed,
		groupArrayIf(carried_from, review_status IS NOT NULL) OVER upload AS moved
	FROM review_runs FINAL WHERE outcome = 'findings accepted'
	WINDOW upload AS (PARTITION BY repository, number, named_at)
)
SELECT r.repository, r.repository_id, r.number, r.harness, r.session, r.round, o.finding, r.named_at, r.ingested_at
FROM review_rounds AS r FINAL
INNER JOIN accepted AS a ON (r.repository, r.number, r.named_at, r.head, r.run) = (a.repository, a.number, a.named_at, a.head, a.run)
INNER JOIN finding_outcomes AS o FINAL ON (r.repository, r.number, r.named_at, r.harness, r.session, r.round)
	= (o.repository, o.number, o.named_at, o.harness, o.session, o.round)
WHERE o.outcome = 'deferred' AND o.finding <= r.findings AND (a.review_status IS NOT NULL OR (a.reviewed = 1 AND has(a.moved, a.head)))
	AND (r.repository, r.number, r.harness, r.session, r.round, o.finding, r.named_at) NOT IN (
		SELECT repository, number, harness, session, round, finding, named_at FROM finding_acceptances
	);

-- High or irreversible findings require a decision even on uphold. For a hand-back,
-- only the deferral of this finding or its carrier settles it, even if the acceptance
-- omits the dispute. The interim status attests the pick; later success gates landing.
CREATE OR REPLACE VIEW v_dispute_rulings AS
WITH RECURSIVE (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT aliases FROM v_alias_lookup) AS aliases,
-- Replacing a PR reposts the same session's rounds. Attribute each ruling to its first surviving PR.
disputes AS (
	SELECT id, unresolved, round_id, finding, tiebroken_at, first.1 AS posted, first.2 AS number,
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
			minOrNullIf(named_at, outcome != 'findings accepted') AS tiebroken_at
		FROM v_review_runs ARRAY JOIN JSONExtractArrayRaw(disputes) AS d
		WHERE disputes != '[]' AND JSONExtractString(d, 'ruling', 'verdict') IN ('dismiss', 'uphold')
		GROUP BY id, unresolved, round_id, finding
	)
),
-- A rename can split a chain across names. Resolve each edge through its own source round.
-- Keep posts under both names when the same round was reposted after the rename.
posted_rounds AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM review_rounds FINAL
),
high_findings AS (
	SELECT r.id, r.unresolved, concat(f.harness, ':', f.session, ':', toString(f.round)), f.finding
	FROM review_findings AS f FINAL
	INNER JOIN posted_rounds AS r ON (r.repository, r.number, r.harness, r.session, r.round)
		= (f.repository, f.number, f.harness, f.session, f.round)
	WHERE NOT f.note AND f.severity = 'high'
),
carries AS (
	SELECT DISTINCT r.id AS id, r.unresolved AS unresolved,
		concat(s.harness, ':', s.session, ':', toString(s.round)) AS round_id, s.finding AS finding,
		assumeNotNull(s.carried_round) AS to_round, assumeNotNull(s.carried_finding) AS to_finding
	FROM finding_supersessions AS s FINAL
	INNER JOIN posted_rounds AS r ON (r.repository, r.number, r.harness, r.session, r.round)
		= (s.repository, s.number, s.harness, s.session, s.round)
	-- Stop at the nearest dispute. A fresh ruling on the carrier supersedes its predecessor.
	WHERE s.carried_round IS NOT NULL AND (r.id, r.unresolved, to_round, to_finding) NOT IN (
		SELECT id, unresolved, round_id, finding FROM disputes
	)
),
-- Walk backwards only from findings actually deferred. A session's round identity
-- survives a replacement PR, and a later acceptance need not repost the dispute.
settled AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, named_at,
		concat(harness, ':', session, ':', toString(round)) AS round_id, finding, [(round_id, finding)] AS trail
	FROM finding_acceptances FINAL
	UNION ALL
	SELECT c.id, c.unresolved, c.named_at, e.round_id, e.finding, arrayPushBack(c.trail, (e.round_id, e.finding))
	FROM settled AS c
	INNER JOIN carries AS e ON e.id = c.id AND e.unresolved = c.unresolved
		AND e.to_round = c.round_id AND e.to_finding = c.finding
	WHERE NOT has(c.trail, (e.round_id, e.finding))
),
deferred AS (
	SELECT id, unresolved, round_id, finding, min(toNullable(named_at)) AS accepted_at
	FROM settled GROUP BY id, unresolved, round_id, finding
),
-- The writer ui_writer_pulls names from per-model spend, so the routing and dispute views agree on a PR's writer.
writers AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, (harness, model, effort) AS writer
	FROM ui_writer_pulls
)
SELECT multiIf(x.id = 0, x.posted, mapContains(names, x.id), names[x.id],
		holders[x.posted] IN (0, x.id), x.posted, concat(x.posted, ' (id ', toString(x.id), ')')) AS repository,
	x.id AS repository_id, x.number AS number, x.round_id AS round_id, x.finding AS finding, x.path AS path, x.title AS title,
	multiIf(x.closed OR (x.verdict = 'uphold' AND NOT x.irreversible
			AND (x.id, x.unresolved, x.round_id, x.finding) NOT IN (SELECT * FROM high_findings)), 'tiebreaker',
		a.accepted_at IS NOT NULL, 'maintainer',
		'handed-back') AS ruled_by,
	multiIf(ruled_by = 'handed-back', NULL, ruled_by = 'tiebreaker' AND x.verdict = 'uphold', 'reviewer', 'refuter') AS sided_with,
	if(ruled_by = 'tiebreaker', x.tiebroken_at, a.accepted_at) AS ruled_at,
	x.round_harness AS round_harness, x.round_session AS round_session, x.round_number AS round_number,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, nullIf(rr.effort, '') AS raising_effort,
	x.peer_harness AS peer_harness, x.peer_model AS peer_model,
	x.tiebreaker_harness AS tiebreaker_harness, x.tiebreaker_model AS tiebreaker_model, x.verdict AS tiebreaker_verdict,
	toBool(x.closed) AS tiebreaker_closed, toBool(x.irreversible) AS irreversible, x.reason AS tiebreaker_reason,
	nullIf(tupleElement(w.writer, 1), '') AS writer_harness, nullIf(tupleElement(w.writer, 2), '') AS writer_model,
	nullIf(tupleElement(w.writer, 3), '') AS writer_effort
FROM disputes AS x
LEFT JOIN deferred AS a ON (a.id, a.unresolved, a.round_id, a.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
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
