ALTER TABLE finding_acceptances
	ADD COLUMN IF NOT EXISTS accepted_by LowCardinality(String) DEFAULT 'maintainer' COMMENT 'Who accepted the deferral: maintainer or advisor' AFTER finding;

ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS accepted_by LowCardinality(Nullable(String)) COMMENT 'Who accepted a findings-accepted run: maintainer or advisor; null otherwise' AFTER outcome;

CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

CREATE OR REPLACE VIEW v_merge_outcomes AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	events AS (
		SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= at, aliases[repository]).2) AS id,
			if(id = 0, repository, '') AS unresolved, number,
			max(afk_unsure) AS unsure, max(waiting) AS waits
		FROM pull_events FINAL WHERE afk_unsure > 0 OR waiting > 0
		GROUP BY id, unresolved, number
	),
	picks AS (
		SELECT repository_id, number, mapFromArrays(groupArray(head), groupArray(toString(mode))) AS modes
		FROM merge_picks FINAL GROUP BY repository_id, number
	),
	reviews AS (
		SELECT id, unresolved, number,
			countIf(JSONLength(decisions) > 0) > 0 AS flagged,
			countIf(JSONExtractBool(ifNull(checkpoint, '{}'), 'locked')) > 0 AS locked,
			countIf(ifNull(author_access = 'read', false)) > 0 AS non_writer,
			countIf(ifNull(changed_codeowners, false)) > 0 AS codeowners,
			countIf(ifNull(changed_github, false)) > 0 AS github,
			countIf(ifNull(changed_rules, false)) > 0 AS rules,
			countIf(outcome = 'findings accepted' AND ifNull(accepted_by, 'maintainer') != 'advisor') > 0 AS accepted
		FROM v_review_runs GROUP BY id, unresolved, number
	),
	bugs AS (
		SELECT repository_id, culprit, groupArray(at) AS times
		FROM v_breakages WHERE repository_id != 0 GROUP BY repository_id, culprit
	),
	if(l.repository_id = 0, l.repository, '') AS missing_name
SELECT l.repository_id AS repository_id, l.repository AS repository, l.number AS number, l.landed_at AS landed_at,
	coalesce(nullIf(m.modes[ifNull(l.tested_head,l.head_sha)], ''), nullIf(m.modes[l.head_sha], ''), 'unknown') AS mode,
	arrayFilter(x -> notEmpty(x), [
		if(startsWith(p.head_ref, 'quest-plan/'), 'quest-plan', ''),
		if(startsWith(p.head_ref, 'quest-import/'), 'quest-import', ''),
		if(startsWith(p.head_ref, 'release-plz'), 'release-plz', ''),
		if(e.unsure > 0, 'AFK (unsure)', ''), if(e.waits > 0, 'Waiting', ''),
		if(r.flagged, 'decisions', ''), if(r.locked, 'checkpoint', ''),
		if(r.non_writer, 'non-writer', ''),
		if(r.codeowners, 'CODEOWNERS', ''),
		if(r.github, '.github/', ''),
		if(r.rules, 'agent rules', ''),
		if(r.accepted, '--accept', '')
	]) AS reasons,
	toBool(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature_7d,
	toBool(arrayExists(t -> t BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY, b.times)) AS escaped_7d
FROM v_landed AS l
LEFT JOIN pulls AS p FINAL ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN picks AS m ON (m.repository_id, m.number) = (l.repository_id, l.number)
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN events AS e ON (e.id, e.unresolved, e.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN bugs AS b ON (b.repository_id, b.culprit) = (l.repository_id, l.number) AND l.repository_id != 0
COMMENT 'Landed PRs with observed merge picks and Ask first signals. Missing telemetry never implies manual selection or eligibility.';

-- A closed dismissal binds. An uphold credits the reviewer unless the maintainer or advisor
-- overrides it by deferring this finding or its carrier, even if the acceptance omits the dispute.
-- Keep advisor deferrals distinct from maintainer rulings in calibration views.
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
	multiIf(ruled_by = 'tiebreaker', x.tiebroken_at, ruled_by IN ('maintainer', 'advisor'), a.deferred_at, NULL) AS ruled_at,
	x.round_harness AS round_harness, x.round_session AS round_session, x.round_number AS round_number,
	nullIf(rr.seat, '') AS seat, nullIf(rr.model, '') AS raising_model, nullIf(rr.effort, '') AS raising_effort,
	x.peer_harness AS peer_harness, x.peer_model AS peer_model,
	x.tiebreaker_harness AS tiebreaker_harness, x.tiebreaker_model AS tiebreaker_model, x.verdict AS tiebreaker_verdict,
	toBool(x.closed) AS tiebreaker_closed, toBool(x.irreversible) AS irreversible, x.reason AS tiebreaker_reason,
	nullIf(tupleElement(w.writer, 1), '') AS writer_harness, nullIf(tupleElement(w.writer, 2), '') AS writer_model,
	nullIf(tupleElement(w.writer, 3), '') AS writer_effort
FROM disputes AS x
LEFT JOIN resolutions AS a ON (a.id, a.unresolved, a.round_id, a.finding)
	= (x.id, x.unresolved, x.round_id, x.finding)
LEFT JOIN v_review_rounds AS rr ON rr.id = x.id AND rr.unresolved = x.unresolved AND rr.number = x.number
	AND rr.harness = x.round_harness AND rr.session = x.round_session AND rr.round = x.round_number
LEFT JOIN writers AS w ON w.id = x.id AND w.unresolved = x.unresolved AND w.number = x.number
COMMENT 'Each tiebreaker-ruled dispute once: who settled it (tiebreaker, maintainer, advisor, handed-back, or superseded), the side taken (reviewer, or refuter: the writer or peer), its round, seats and writer';

-- Sum the counts before computing rates across seats or models.
CREATE OR REPLACE VIEW v_dispute_win_rates AS
WITH 1.96 AS z, reviewer_wins / rulings AS p,
	z * sqrt(p * (1 - p) / rulings + z * z / (4 * rulings * rulings)) AS spread
SELECT seat, raising_model, count() AS rulings, countIf(sided_with = 'reviewer') AS reviewer_wins,
	countIf(sided_with = 'refuter') AS refuter_wins,
	countIf(ruled_by = 'tiebreaker') AS tiebreaker_rulings, countIf(ruled_by = 'maintainer') AS maintainer_rulings,
	countIf(ruled_by = 'advisor') AS advisor_rulings,
	100 * p AS reviewer_win_pct,
	100 * (p + z * z / (2 * rulings) - spread) / (1 + z * z / rulings) AS reviewer_win_low_pct,
	100 * (p + z * z / (2 * rulings) + spread) / (1 + z * z / rulings) AS reviewer_win_high_pct
FROM v_dispute_rulings
WHERE sided_with IS NOT NULL
GROUP BY seat, raising_model
COMMENT 'Lifetime settled dispute rulings per raising seat and model: how often the ruling sided with the raising reviewer, with its 95% Wilson interval';
