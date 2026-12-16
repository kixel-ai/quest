ALTER TABLE sessions ADD COLUMN IF NOT EXISTS experiments Map(LowCardinality(String), LowCardinality(String))
	COMMENT 'Concurrent routing assignments by experiment ID. Older rows carry only cohort and arm.';

CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens,
	cost, complete, unpriced_codes, catalog_revision, start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host,
	if(notEmpty(experiments), experiments,
		if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS experiments
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

-- Each PR with a writing session: the writer that ran, as the model, effort and harness most of its implementing and
-- iterating spend ran on (the routed entry where a session priced none); the PR's first armed writing session's arm;
-- when its first writing session started; the plan-advice draw (`plan_advice`, null where no writing session recorded one) of its first writing session to
-- record one, at that session's routed size; whether any of its writing sessions fell past a routed entry; and its
-- lifetime cost, reviews, hand-back, and escapes. A PR is mature for a window once it landed that many days ago; it
-- escaped within it when a breakage, as maintainer corrections leave it, names it in that many days after landing.
CREATE OR REPLACE VIEW ui_writer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
-- Releases embed X.Y.Z (0.39.13 was the last tag before the M share changed). Flakes embed a short
-- main commit. Resolve those against Quest's push history, never the date a session ran an old build.
builds AS (
	SELECT left(commit, 7) AS rev, min(pushed_at) AS pushed
	FROM quest_trees WHERE repository = 'kixel-ai/quest' GROUP BY rev HAVING uniqExact(commit) = 1
),
writing AS (
	SELECT harness, session, start, role, size, rules_version, arm, cohort, repository, pulls,
		if(notEmpty(experiments), experiments,
			if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS assignments,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved,
		JSONLength(raw, 'routing', 'passed') > 0 AS fell,
		JSONExtract(raw, 'routing', 'planAdvice', 'Nullable(Bool)') AS advice,
		arrayFilter(m -> tupleElement(m, 1) IS NOT NULL,
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost')), models)) AS priced,
		if(empty(priced), [(model, effort, toFloat64(0))], priced) AS spent
	FROM sessions FINAL
	WHERE role IN ('implementing', 'iterating') AND notEmpty(pulls)
),
spend AS (
	SELECT id, unresolved, number, harness, ifNull(tupleElement(s, 1), 'unknown') AS model,
		ifNull(tupleElement(s, 2), 'unknown') AS effort, sum(tupleElement(s, 3) / length(pulls)) AS cost
	FROM writing ARRAY JOIN pulls AS number ARRAY JOIN spent AS s
	GROUP BY id, unresolved, number, harness, model, effort
),
writers AS (
	SELECT id, unresolved, number, argMax((harness, model, effort), (model != 'unknown', cost, harness, model, effort)) AS writer
	FROM spend GROUP BY id, unresolved, number
),
firsts AS (
	SELECT id, unresolved, number, any(repository) AS seen, min(start) AS started_at,
		-- A later session may enroll in another experiment. Keep each ID's earliest draw independently.
		mapApply((k, v) -> (k, v.4), minMap(mapApply((k, v) -> (k, (start, harness, session, v)), assignments))) AS experiments,
		argMinIf(arm, start, arm IS NOT NULL) AS first_arm,
		argMinIf(cohort, start, arm IS NOT NULL) AS first_cohort, max(fell) AS any_fell,
		argMinIf(size, start, role = 'implementing') AS routed_size,
		argMin((advice, size, rules_version), (advice IS NULL, start, harness, session)) AS draw
	FROM writing ARRAY JOIN pulls AS number
	GROUP BY id, unresolved, number
),
-- A seat that restarts in a fresh session numbers its rounds from 1 again, so only its first session's first round
-- counts toward the writer's first-round findings.
seats AS (
	SELECT r.id AS id, r.unresolved AS unresolved, r.number AS number, uniqExact(r.session, r.round) AS rounds,
		argMin(r.findings, (if(s.session = '', r.named_at, s.start), r.round)) AS first_findings
	FROM v_review_rounds AS r LEFT JOIN (SELECT harness, session, start FROM v_sessions) AS s
		ON s.harness = r.harness AND s.session = r.session
	WHERE r.seat != 'shadow'
	GROUP BY id, unresolved, number, r.harness, r.seat
),
reviews AS (
	SELECT id, unresolved, number, sum(rounds) AS rounds, sum(first_findings) AS first_round_findings
	FROM seats GROUP BY id, unresolved, number
),
-- A PR its writer handed back: a writing session's decision on it while its body held `## Waiting` items, which
-- `quest ready` strips from the body once settled, so the decision keeps what the body loses; or waits in its body
-- now, which a writer that recorded no decision leaves.
asked AS (
	SELECT DISTINCT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, assumeNotNull(number) AS number
	FROM decisions FINAL WHERE role IN ('implementing', 'iterating') AND waiting > 0 AND number IS NOT NULL
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
escapes AS (
	SELECT l.id AS id, l.number AS number,
		countIf(b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY) > 0 AS escaped_7d,
		countIf(b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 28 DAY) > 0 AS escaped_28d
	FROM landed AS l INNER JOIN v_breakages AS b ON b.repository_id = l.id AND b.culprit = l.number
	WHERE l.id != 0
	GROUP BY id, number
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, quest, size,
		notEmpty(waits) AS waiting
	FROM v_pulls
),
costs AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, total_cost, total_cost_complete
	FROM v_pr_cost
)
SELECT multiIf(w.id = 0, w.unresolved, mapContains(names, w.id), names[w.id],
		holders[f.seen] IN (0, w.id), f.seen, concat(f.seen, ' (id ', toString(w.id), ')')) AS repository,
	w.id AS repository_id, w.number AS number, nullIf(p.title, '') AS title, p.quest AS quest,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(w.number)), NULL) AS pr_url,
	coalesce(p.size, f.routed_size) AS size, tupleElement(w.writer, 1) AS harness, tupleElement(w.writer, 2) AS model,
	tupleElement(w.writer, 3) AS effort,
	concat('writer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort) AS cell,
	nullIf(f.first_arm, '') AS arm, nullIf(f.first_cohort, '') AS cohort, f.experiments AS experiments, f.draw.1 AS plan_advice,
	multiIf(match(f.draw.3, '^[0-9]+[.][0-9]+[.][0-9]+$'),
		multiIf(arrayMap(n -> toUInt32OrZero(n), splitByChar('.', f.draw.3)) > [0, 39, 13], 2,
			arrayMap(n -> toUInt32OrZero(n), splitByChar('.', f.draw.3)) >= [0, 39, 3], 1, 0),
		b.pushed >= toDateTime('2026-12-13 20:19:35', 'UTC'), 2,
		b.pushed >= toDateTime('2026-12-09 20:17:47', 'UTC'), 1, 0) AS advice_phase,
	if(plan_advice IS NULL, NULL, f.draw.2) AS advice_size, f.any_fell::Bool AS fell_through,
	f.started_at AS started_at, (r.rounds > 0)::Bool AS reviewed, r.rounds AS rounds,
	r.first_round_findings AS first_round_findings,
	((w.id, w.unresolved, w.number) IN (SELECT id, unresolved, number FROM asked) OR p.waiting)::Bool AS handed_back,
	if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at) AS landed_at,
	c.total_cost AS total_cost, c.total_cost_complete AS total_cost_complete,
	ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)::Bool AS mature_7d, (mature_7d AND e.escaped_7d)::Bool AS escaped_7d,
	ifNull(landed_at <= now64(3) - INTERVAL 28 DAY, false)::Bool AS mature_28d, (mature_28d AND e.escaped_28d)::Bool AS escaped_28d
FROM writers AS w
INNER JOIN firsts AS f ON (f.id, f.unresolved, f.number) = (w.id, w.unresolved, w.number)
LEFT JOIN builds AS b ON b.rev = f.draw.3
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (w.id, w.unresolved, w.number)
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (w.id, w.unresolved, w.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (w.id, w.unresolved, w.number)
LEFT JOIN escapes AS e ON (e.id, e.number) = (w.id, w.number)
LEFT JOIN costs AS c ON (c.id, c.unresolved, c.number) = (w.id, w.unresolved, w.number)
COMMENT 'Dashboard: each written PR''s writer that ran (most writing spend), first arm, recorded plan-advice draw, fall-through, lifetime cost with later fixes, review rounds, first-round findings, hand-back, and mature 7- and 28-day escapes';

-- Each reviewer seat's returns on each PR it reviewed, under the model and effort that ran it and the PR's quest size
-- (else the level its session was routed at): its rounds and their cost, as the reviewing session's split over its
-- rounds plus its sub-agents' shares; its findings net of superseded copies carried into later rounds, by outcome as
-- v_finding_outcomes settles them, superseded and unobserved (open) ones apart; whether another seat reviewed one of
-- its heads (`shared`); whether it scored a round 0 to 3, the wrong approach; its fixed findings no other seat
-- raised on the same head within 3 lines (`unique_fixed`), counted only on heads another seat reviewed; and the escaped
-- bugs later found naming the PR, which it missed. `sub_cost` prices its cost on a $200 subscription, as ui_reviewers
-- did, which this replaces.
CREATE OR REPLACE VIEW ui_reviewer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
rounds AS (
	SELECT *, count() OVER (PARTITION BY harness, session) AS session_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds
),
findings AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, f.harness AS harness, f.session AS session,
		f.round AS round, f.path AS path, f.line_start AS line, f.outcome AS outcome, r.head AS head, r.seat AS seat
	FROM v_finding_outcomes AS f
	INNER JOIN v_review_rounds AS r ON (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
		= (f.id, f.unresolved, f.number, f.harness, f.session, f.round)
	WHERE r.seat != 'shadow'
),
heads AS (
	SELECT id, unresolved, number, head, uniqExact(harness, seat) AS seats
	FROM v_review_rounds WHERE seat != 'shadow' GROUP BY id, unresolved, number, head
),
raised AS (
	SELECT id, unresolved, number, head, groupArray((harness, seat, path, line)) AS raised
	FROM findings GROUP BY id, unresolved, number, head
),
by_round AS (
	SELECT f.id AS id, f.unresolved AS unresolved, f.number AS number, f.harness AS harness, f.session AS session,
		f.round AS round, countIf(f.outcome = 'fixed') AS fixed, countIf(f.outcome = 'refuted') AS refuted,
		countIf(f.outcome = 'deferred') AS deferred, countIf(f.outcome = 'superseded') AS superseded,
		countIf(f.outcome = '') AS open,
		countIf(f.outcome = 'fixed' AND h.seats > 1 AND NOT arrayExists(x -> (tupleElement(x, 1), tupleElement(x, 2)) != (f.harness, f.seat)
			AND tupleElement(x, 3) = f.path
			AND (tupleElement(x, 4) IS NULL OR f.line IS NULL OR abs(toInt64(tupleElement(x, 4)) - toInt64(f.line)) <= 3), g.raised))
			AS unique_fixed
	FROM findings AS f
	LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (f.id, f.unresolved, f.number, f.head)
	LEFT JOIN raised AS g ON (g.id, g.unresolved, g.number, g.head) = (f.id, f.unresolved, f.number, f.head)
	GROUP BY id, unresolved, number, harness, session, round
),
reviewing AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions WHERE notEmpty(parent) AND role = 'reviewing'
),
children AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost,
		min(cost_complete) AS cost_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
),
unscoped AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, size
	FROM v_pulls
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
bugs AS (
	SELECT culprit_repository_id AS id, assumeNotNull(culprit) AS number, count() AS bugs
	FROM v_escaped_bugs WHERE culprit IS NOT NULL GROUP BY id, number
)
SELECT multiIf(r.id = 0, r.unresolved, mapContains(names, r.id), names[r.id],
		holders[any(r.repository)] IN (0, r.id), any(r.repository), concat(any(r.repository), ' (id ', toString(r.id), ')'))
		AS repository,
	r.id AS repository_id, r.number AS number, any(nullIf(p.title, '')) AS title,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url,
	any(if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at)) AS landed_at, coalesce(p.size, s.size) AS size,
	r.harness AS harness, r.model AS model, r.effort AS effort, r.seat AS seat,
	concat('reviewer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort, ':', seat) AS cell,
	-- Merge each cell's earliest draws across the seat, even when a restart changed model or effort.
	mapApply((k, v) -> (k, v.3), minMap(minMap(mapApply((k, v) -> (k, (s.start, s.session, v)), s.experiments)))
		OVER (PARTITION BY r.id, r.unresolved, r.number, r.harness, r.seat)) AS experiments,
	count() AS rounds, toInt64(sum(r.findings)) - toInt64(sum(o.superseded)) AS findings, sum(o.fixed) AS fixed, sum(o.refuted) AS refuted,
	sum(o.deferred) AS deferred, sum(o.superseded) AS superseded, sum(o.open) AS open, sum(o.unique_fixed) AS unique_fixed,
	(max(h.seats) > 1)::Bool AS shared,
	(countIf(r.score <= 3) > 0)::Bool AS wrong_approach, any(ifNull(b.bugs, 0)) AS missed_bugs,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost,
	if(mapContains(multipliers, r.model), cost / multipliers[r.model], NULL) AS sub_cost,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds
FROM rounds AS r
LEFT JOIN by_round AS o ON (o.id, o.unresolved, o.number, o.harness, o.session, o.round)
	= (r.id, r.unresolved, r.number, r.harness, r.session, r.round)
LEFT JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.session AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.session AND u.id = r.id
	AND u.unresolved = r.unresolved
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (r.id, r.unresolved, r.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (r.id, r.unresolved, r.number)
LEFT JOIN heads AS h ON (h.id, h.unresolved, h.number, h.head) = (r.id, r.unresolved, r.number, r.head)
LEFT JOIN bugs AS b ON (b.id, b.number) = (r.id, r.number)
WHERE r.seat != 'shadow'
GROUP BY r.id, r.unresolved, r.number, size, r.harness, r.model, r.effort, r.seat
COMMENT 'Dashboard: each reviewer seat''s rounds, API list-price and $200 subscription-effective cost, findings by outcome (superseded and open apart), wrong-approach score, unique fixed catches, and missed escaped bugs on each PR it reviewed';
