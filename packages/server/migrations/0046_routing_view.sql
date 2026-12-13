-- The Cost & Routing dashboard's routing view, one row per PR so its panels aggregate under the repository filter and
-- list the PRs behind each cell: each PR's writer with its lifetime cost and outcomes, each reviewer seat's returns on
-- each PR it reviewed, each PR's A/B arms, and each landed PR's session coverage by host. Writers and reviewers count
-- under the model and effort that ran, whatever routed them, and nothing reads a risk tier.

-- Each PR with a writing session: the writer that ran, as the model, effort and harness most of its implementing and
-- iterating spend ran on (the routed entry where a session priced none); the PR's first armed writing session's arm;
-- whether its first implementing session fell past a routed entry; and its lifetime cost, reviews, hand-back, and
-- escapes. A PR is mature for a window once it landed that many days ago; it escaped within it when a breakage, as
-- maintainer corrections leave it, names it in that many days after landing.
CREATE OR REPLACE VIEW ui_writer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
writing AS (
	SELECT harness, session, start, role, size, arm, cohort, repository, pulls,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved,
		JSONLength(raw, 'routing', 'passed') > 0 AS fell,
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
	SELECT id, unresolved, number, any(repository) AS seen, argMinIf(arm, start, arm IS NOT NULL) AS first_arm,
		argMinIf(cohort, start, arm IS NOT NULL) AS first_cohort, argMinIf(fell, start, role = 'implementing') AS first_fell,
		argMinIf(size, start, role = 'implementing') AS routed_size
	FROM writing ARRAY JOIN pulls AS number
	GROUP BY id, unresolved, number
),
reviews AS (
	SELECT id, unresolved, number, uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
		sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
	FROM v_review_rounds GROUP BY id, unresolved, number
),
-- A PR handed back to the maintainer: a decision put to them on it, or `## Waiting` items in its body now.
asked AS (
	SELECT DISTINCT tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2) AS id,
		if(id = 0, repository, '') AS unresolved, assumeNotNull(number) AS number
	FROM decisions FINAL WHERE surfaced AND number IS NOT NULL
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
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, quest, size, opened_at,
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
	if(p.opened_at = toDateTime64(0, 3, 'UTC'), NULL, p.opened_at) AS opened_at,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(w.number)), NULL) AS pr_url,
	coalesce(p.size, f.routed_size) AS size, tupleElement(w.writer, 1) AS harness, tupleElement(w.writer, 2) AS model,
	tupleElement(w.writer, 3) AS effort,
	concat('writer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort) AS cell,
	nullIf(f.first_arm, '') AS arm, nullIf(f.first_cohort, '') AS cohort, f.first_fell::Bool AS fell_through,
	(r.rounds > 0)::Bool AS reviewed, r.rounds AS rounds, r.first_round_findings AS first_round_findings,
	((w.id, w.unresolved, w.number) IN (SELECT id, unresolved, number FROM asked) OR p.waiting)::Bool AS handed_back,
	if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at) AS landed_at,
	c.total_cost AS total_cost, c.total_cost_complete AS total_cost_complete,
	ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)::Bool AS mature_7d, (mature_7d AND e.escaped_7d)::Bool AS escaped_7d,
	ifNull(landed_at <= now64(3) - INTERVAL 28 DAY, false)::Bool AS mature_28d, (mature_28d AND e.escaped_28d)::Bool AS escaped_28d
FROM writers AS w
INNER JOIN firsts AS f ON (f.id, f.unresolved, f.number) = (w.id, w.unresolved, w.number)
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (w.id, w.unresolved, w.number)
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (w.id, w.unresolved, w.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (w.id, w.unresolved, w.number)
LEFT JOIN escapes AS e ON (e.id, e.number) = (w.id, w.number)
LEFT JOIN costs AS c ON (c.id, c.unresolved, c.number) = (w.id, w.unresolved, w.number)
COMMENT 'Dashboard: each written PR''s writer that ran (most writing spend), first arm, fall-through, lifetime cost with later fixes, review rounds, first-round findings, hand-back, and mature 7- and 28-day escapes';

-- Each reviewer seat's returns on each PR it reviewed, under the model and effort that ran it and the PR's quest size
-- (else the level its session was routed at): its rounds and their cost, as the reviewing session's split over its
-- rounds plus its sub-agents' shares; its findings by outcome as v_finding_outcomes settles them, superseded and
-- unobserved (open) ones apart; whether it scored a round 0 to 3, the wrong approach; its fixed findings no other seat
-- raised on the same head within 3 lines (`unique_fixed`), counted only on heads another seat reviewed; and the escaped
-- bugs later found naming the PR, which it missed.
CREATE OR REPLACE VIEW ui_reviewer_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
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
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, size, merged_at
	FROM v_pulls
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
	any(p.merged_at) AS merged_at, coalesce(p.size, s.size) AS size, r.harness AS harness, r.model AS model,
	r.effort AS effort, r.seat AS seat,
	concat('reviewer:', ifNull(size, '-'), ':', harness, ':', model, ':', effort, ':', seat) AS cell,
	count() AS rounds, sum(r.findings) AS findings, sum(o.fixed) AS fixed, sum(o.refuted) AS refuted,
	sum(o.deferred) AS deferred, sum(o.superseded) AS superseded, sum(o.open) AS open, sum(o.unique_fixed) AS unique_fixed,
	(countIf(r.score <= 3) > 0)::Bool AS wrong_approach, any(ifNull(b.bugs, 0)) AS missed_bugs,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost,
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
LEFT JOIN bugs AS b ON (b.id, b.number) = (r.id, r.number)
WHERE r.seat != 'shadow'
GROUP BY r.id, r.unresolved, r.number, size, r.harness, r.model, r.effort, r.seat
COMMENT 'Dashboard: each reviewer seat''s rounds, cost, findings by outcome (superseded and open apart), wrong-approach score, unique fixed catches, and missed escaped bugs on each PR it reviewed';

DROP VIEW IF EXISTS ui_reviewers;

-- Each PR in each running A/B arm, with the writer that ran and the arm's share of the draw in 256ths, which
-- packages/cli/src/models.ts sets and routing.test.ts holds this view to. A writer arm is the PR's first armed writing
-- session's. Pre-start quest advice (`plan-advice`) draws each M, L, and XL quest PR opened since it started on
-- 2026-12-09 by `sha256('plan-advice:<quest>')`'s first byte, M and L/XL apart since their shares differ; its rows
-- leave the writer out, which its draw does not set.
CREATE OR REPLACE VIEW ui_experiment_pulls AS
WITH map('m-writer-effort', 128, 'l-neon-writer', 64, 'xl-neon-writer', 64) AS writer_b,
	map('M', 64, 'L', 192, 'XL', 192) AS advised
SELECT repository, repository_id, number, title, pr_url, in_cohort AS cohort, in_arm AS arm, model, effort,
	concat('arm:', in_cohort, ':', in_arm, ':', ifNull(model, '-'), ':', ifNull(effort, '-')) AS cell,
	arm_share AS share, landed_at, total_cost, total_cost_complete, mature_7d, escaped_7d, mature_28d, escaped_28d
FROM (
	SELECT repository, repository_id, number, title, pr_url, assumeNotNull(cohort) AS in_cohort, assumeNotNull(arm) AS in_arm,
		model::Nullable(String) AS model, effort::Nullable(String) AS effort,
		if(mapContains(writer_b, in_cohort), if(in_arm = 'B', writer_b[in_cohort], 256 - writer_b[in_cohort]), NULL)::Nullable(UInt16)
			AS arm_share,
		landed_at, total_cost, total_cost_complete, mature_7d, escaped_7d, mature_28d, escaped_28d
	FROM ui_writer_pulls WHERE cohort IS NOT NULL AND arm IS NOT NULL
	UNION ALL
	SELECT repository, repository_id, number, title, pr_url, if(size = 'M', 'plan-advice-M', 'plan-advice-L/XL'),
		if(drawn, 'advised', 'control'), NULL, NULL, if(drawn, share, 256 - share)::Nullable(UInt16),
		landed_at, total_cost, total_cost_complete, mature_7d, escaped_7d, mature_28d, escaped_28d
	FROM (
		SELECT *, advised[assumeNotNull(size)] AS share,
			reinterpretAsUInt8(substring(SHA256(concat('plan-advice:', assumeNotNull(quest))), 1, 1)) < share AS drawn
		FROM ui_writer_pulls
		WHERE quest IS NOT NULL AND size IN ('M', 'L', 'XL') AND opened_at >= toDateTime64('2026-12-09', 3, 'UTC')
	)
)
COMMENT 'Dashboard: each PR in each A/B arm (writer cohorts by their first armed session, plan-advice by its hash draw) with the writer that ran, the arm''s share in 256ths, cost, and mature escapes';

-- Each landed PR once per host that uploaded a session on it, `(no sessions)` for one no session names, so a host's
-- share of measured landed PRs and the PRs with no spend on record read apart. `complete` is false where any of the
-- host's sessions on it priced only a lower bound.
CREATE OR REPLACE VIEW ui_pr_coverage AS
WITH sessions AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number,
		if(host = 'r2-backfill', '(unknown)', host) AS host, count() AS sessions, min(cost_complete) AS complete
	FROM v_session_pulls GROUP BY repository_id, unresolved, number, host
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.number AS number, l.landed_at AS landed_at,
	if(s.host = '', '(no sessions)', s.host) AS host, s.sessions AS sessions, if(s.host = '', false, s.complete)::Bool AS complete
FROM (SELECT repository, repository_id, if(repository_id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY repository, repository_id, unresolved, number) AS l
LEFT JOIN sessions AS s ON (s.repository_id, s.unresolved, s.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Dashboard: each landed PR per host that uploaded a session on it, or `(no sessions)`, with whether that host''s spend on it is complete';
