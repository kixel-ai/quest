-- Lifetime counts per repository and Quest build (`rules_version`), each attributed to the build its own rows recorded:
-- a landed PR to its latest writing (implementing or iterating) session's, review rounds and settled finding outcomes to
-- their run's, and spend to each session's. A blank or missing build, as older posts carry, reads as `unknown`. Counts
-- add across repositories, so a reader derives rates from their sums. As in v_model_cells, a PR escaped within 7 days
-- when a breakage was found by 7 days after a landing at least 7 days old, landing no later than its `escapes_until`.
CREATE OR REPLACE VIEW ui_rules_deltas AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	v -> coalesce(nullIf(v, ''), 'unknown') AS build,
spend AS (
	SELECT id, unresolved, any(posted) AS seen, version, uniqExact(number) AS spent_prs, sum(cost) AS spend,
		uniqExactIf((harness, session), NOT cost_complete) AS incomplete_sessions, min(start) AS first_seen
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, repository AS posted, number, build(rules_version) AS version, start,
			cost / length(pulls) AS cost, cost_complete, harness, session
		FROM v_priced_sessions ARRAY JOIN pulls AS number
	)
	GROUP BY id, unresolved, version
),
writers AS (
	SELECT id, unresolved, number, argMax(build(rules_version), (start, end, session)) AS version
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, rules_version, start, end, session
		FROM v_sessions ARRAY JOIN pulls AS number
		WHERE hasAny(roles, ['implementing', 'iterating'])
	)
	GROUP BY id, unresolved, number
), landed AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, number,
		min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
), bugs AS (
	SELECT repository_id AS id, culprit AS number, groupArray((at, escapes_until)) AS found
	FROM v_breakage_links WHERE culprit != 0
	GROUP BY id, number
), merges AS (
	SELECT l.id AS id, l.unresolved AS unresolved, any(l.shown) AS seen, build(w.version) AS version, count() AS merged,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature,
		countIf(l.landed_at <= now64(3) - INTERVAL 7 DAY
			AND arrayExists(t -> t.1 <= l.landed_at + INTERVAL 7 DAY AND l.landed_at <= t.2, b.found)) AS escapes
	FROM landed AS l
	LEFT JOIN writers AS w ON w.id = l.id AND w.unresolved = l.unresolved AND w.number = l.number
	LEFT JOIN bugs AS b ON b.id = l.id AND b.number = l.number
	WHERE l.landed_at <= now64(3)
	GROUP BY id, unresolved, version
), runs AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository AS posted, number, head, run, build(rules_version) AS version
	FROM review_runs FINAL
	ORDER BY ingested_at DESC LIMIT 1 BY id, unresolved, number, head, run
),
-- Each settled finding's latest outcome, by the repository ID its post carried, else the one its name resolved to when
-- it was read, so an outcome posted under a name the repository has since changed still meets its round.
outcomes AS (
	SELECT id, unresolved, number, harness, session, round, countIf(outcome NOT IN ('', 'superseded')) AS settled,
		countIf(outcome = 'refuted') AS refuted
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number, harness, session, round, finding,
			argMax(outcome, ingested_at) AS outcome
		FROM finding_outcomes FINAL
		GROUP BY id, unresolved, number, harness, session, round, finding
	)
	GROUP BY id, unresolved, number, harness, session, round
), reviews AS (
	SELECT r.id AS id, r.unresolved AS unresolved, any(r.posted) AS seen, r.version AS version,
		uniqExact(r.number) AS reviewed_prs, countIf(rr.seat NOT IN ('', 'shadow')) AS rounds, sum(o.settled) AS settled,
		sum(o.refuted) AS refuted
	FROM runs AS r
	LEFT JOIN v_review_rounds AS rr ON rr.id = r.id AND rr.unresolved = r.unresolved AND rr.number = r.number
		AND rr.head = r.head AND rr.run = r.run
	LEFT JOIN outcomes AS o ON o.id = rr.id AND o.unresolved = rr.unresolved AND o.number = rr.number
		AND o.harness = rr.harness AND o.session = rr.session AND o.round = rr.round
	GROUP BY id, unresolved, version
)
SELECT multiIf(id = 0, unresolved, mapContains(names, id), names[id],
		holders[any(seen)] IN (0, id), any(seen), concat(any(seen), ' (id ', toString(id), ')')) AS repository,
	id AS repository_id, version AS rules_version, minOrNull(first) AS first_seen, sum(merged_prs) AS merged_prs,
	sum(mature_prs) AS mature_prs, sum(escaped_prs) AS escaped_prs, sum(reviewed) AS reviewed_prs, sum(review_rounds) AS rounds,
	sum(settled_findings) AS settled, sum(refuted_findings) AS refuted, sum(prs) AS spent_prs, sum(cost) AS spend_usd,
	sum(incomplete) AS incomplete_sessions
FROM (
	SELECT id, unresolved, seen, version, toNullable(first_seen) AS first, 0 AS merged_prs, 0 AS mature_prs,
		0 AS escaped_prs, 0 AS reviewed, 0 AS review_rounds, 0 AS settled_findings, 0 AS refuted_findings,
		spent_prs AS prs, spend AS cost, incomplete_sessions AS incomplete
	FROM spend
	UNION ALL SELECT id, unresolved, seen, version, NULL, merged, mature, escapes, 0, 0, 0, 0, 0, 0, 0 FROM merges
	UNION ALL SELECT id, unresolved, seen, version, NULL, 0, 0, 0, reviewed_prs, rounds, settled, refuted, 0, 0, 0 FROM reviews
)
GROUP BY id, unresolved, version
COMMENT 'Dashboard: lifetime landed, 7-day mature and escaped, reviewed, review round, settled and refuted finding, and spent PR counts and spend per repository and Quest build (rules_version)';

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
			countIf(outcome = 'findings accepted' AND ifNull(accepted_by, 'maintainer') != 'advisor') > 0 AS accepted
		FROM v_review_runs GROUP BY id, unresolved, number
	),
	bugs AS (
		SELECT repository_id, culprit, groupArray((at, escapes_until)) AS times
		FROM v_breakage_links GROUP BY repository_id, culprit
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
		if(r.accepted, '--accept', '')
	]) AS reasons,
	toBool(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature_7d,
	toBool(arrayExists(t -> t.1 <= l.landed_at + INTERVAL 7 DAY AND l.landed_at <= t.2, b.times)) AS escaped_7d
FROM v_landed AS l
LEFT JOIN pulls AS p FINAL ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN picks AS m ON (m.repository_id, m.number) = (l.repository_id, l.number)
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN events AS e ON (e.id, e.unresolved, e.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN bugs AS b ON (b.repository_id, b.culprit) = (l.repository_id, l.number) AND l.repository_id != 0
COMMENT 'Landed PRs with observed merge picks and Ask first signals. Missing telemetry never implies manual selection or eligibility.';

-- A seat that restarts in a fresh session, or falls back to another harness, numbers its rounds from 1 again, so only
-- its earliest round counts toward the writer's first-round findings.
CREATE OR REPLACE VIEW v_pr_rounds AS
SELECT id, unresolved, number, sum(seat_rounds) AS rounds, sum(first_findings) AS first_round_findings
FROM (
	SELECT r.id AS id, r.unresolved AS unresolved, r.number AS number,
		uniqExact(r.harness, r.session, r.round) AS seat_rounds,
		argMin(r.findings, (if(s.session = '', r.named_at, s.start), r.round, r.session)) AS first_findings
	FROM v_review_rounds AS r LEFT JOIN (SELECT harness, arrayJoin(snapshots) AS session, start FROM v_sessions) AS s
		ON s.harness = r.harness AND s.session = r.session
	WHERE r.seat != 'shadow'
	GROUP BY id, unresolved, number, r.seat
)
GROUP BY id, unresolved, number
COMMENT 'Each reviewed PR''s gating rounds and first-round findings, each seat''s first round once however often it restarted';

-- Compute model maturity and escapes from one expansion of v_landed.
CREATE OR REPLACE VIEW v_model_cells AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	reviewed AS (
		SELECT DISTINCT if(repository_id != 0, repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved, number
		FROM review_runs FINAL
	),
	-- One row per mature PR, even when several breakages fall inside its window. Keep unresolved
	-- repositories separate as in worked. Only resolved IDs can have admitted breakages.
	mature AS (
		SELECT l.repository_id AS id, if(id = 0, l.repository, '') AS unresolved, l.number AS number,
			true AS merged, countIf(b.culprit != 0 AND b.at <= l.landed_at + INTERVAL 7 DAY AND l.landed_at <= b.escapes_until) > 0 AS escaped
		FROM v_landed AS l
		LEFT JOIN v_breakage_links AS b ON b.repository_id = l.repository_id AND b.culprit = l.number
		WHERE l.landed_at <= now64(3) - INTERVAL 7 DAY
		GROUP BY id, unresolved, number
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost, min(cost_complete) AS cost_complete
		FROM v_priced_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	-- Each PR a cell worked on once across its repository's names.
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository_id, if(repository_id = 0, repository, '') AS unresolved, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			countIf((w.repository_id, w.unresolved, w.number) IN reviewed) AS reviewed_pulls,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.rounds, 0), (w.repository_id, w.unresolved, w.number) IN reviewed)) AS rounds_per_pull,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.first_round_findings, 0), (w.repository_id, w.unresolved, w.number) IN reviewed))
				AS first_round_findings_per_pull,
			countIf(m.merged) AS merged_7d, countIf(m.escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN mature AS m ON m.id = w.repository_id AND m.unresolved = w.unresolved AND m.number = w.number
		LEFT JOIN v_pr_rounds AS r ON r.id = w.repository_id AND r.unresolved = w.unresolved AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost_complete AS cost_complete, c.cost / c.sessions AS cost_per_session, c.cost_complete AS cost_per_session_complete,
	p.pulls AS pulls, p.reviewed_pulls AS reviewed_pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds and first-round findings per reviewed PR, and 7-day escaped-bug rate from trusted landing by (size, role, model, effort)';

-- 0023's ui_models with subscription-effective spend alongside API list-price spend.
CREATE OR REPLACE VIEW ui_models AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers
SELECT size, role, model, effort, sessions, cost AS spend_usd,
	if(mapContains(multipliers, ifNull(model, '')), cost / multipliers[ifNull(model, '')], NULL) AS sub_spend_usd,
	cost_complete AS spend_usd_complete, reviewed_pulls, rounds_per_pull,
	first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
FROM v_model_cells
COMMENT 'Dashboard: lifetime API list-price and $200 subscription-effective cost and quality by size, role, model, and effort';

-- The model each PR's writing sessions spent most on, a routed model with no spend on record ranking last.
CREATE OR REPLACE VIEW v_pr_writers AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
spend AS (
	SELECT id, unresolved, number, harness, ifNull(tupleElement(s, 1), 'unknown') AS model,
		ifNull(tupleElement(s, 2), 'unknown') AS effort, sum(tupleElement(s, 3) / length(pulls)) AS cost
	FROM (
		SELECT harness, pulls,
			if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved,
			arrayFilter(m -> tupleElement(m, 1) IS NOT NULL,
				arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost')), models)) AS priced,
			if(empty(priced), [(model, effort, toFloat64(0))], priced) AS spent
		FROM v_sessions
		WHERE hasAny(roles, ['implementing', 'iterating']) AND notEmpty(pulls)
	) ARRAY JOIN pulls AS number ARRAY JOIN spent AS s
	GROUP BY id, unresolved, number, harness, model, effort
)
SELECT id, unresolved, number, tupleElement(writer, 1) AS harness, tupleElement(writer, 2) AS model,
	tupleElement(writer, 3) AS effort
FROM (
	SELECT id, unresolved, number, argMax((harness, model, effort), (model != 'unknown', cost, harness, model, effort)) AS writer
	FROM spend GROUP BY id, unresolved, number
)
COMMENT 'Each written PR''s one writer: the harness, model and effort its implementing and iterating sessions spent most on (`unknown` when none was recorded), by resolved repository ID (`id`, else its name as `unresolved`)';

-- Each written PR's writer (v_pr_writers) and when its first writing session started; the plan-advice draw
-- (`plan_advice`, null where no writing session recorded one) of its first writing session to record one, at that
-- session's routed size; whether any of its writing sessions fell past a routed entry; and its lifetime cost, reviews,
-- and escapes. A PR is mature for a window once it landed that many days ago; it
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
	SELECT harness, session, start, roles, size, arm, cohort, repository, pulls, experiments AS assignments, plan_advice,
		fell_through,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_sessions
	WHERE hasAny(roles, ['implementing', 'iterating']) AND notEmpty(pulls)
),
firsts AS (
	SELECT id, unresolved, number, any(repository) AS seen, min(start) AS started_at,
		-- A later session may enroll in another experiment. Keep each ID's earliest draw independently.
		mapApply((k, v) -> (k, v.4), minMap(mapApply((k, v) -> (k, (start, harness, session, v)), assignments))) AS experiments,
		argMinIf(arm, start, arm IS NOT NULL) AS first_arm,
		argMinIf(cohort, start, arm IS NOT NULL) AS first_cohort, max(fell_through) AS any_fell,
		argMinIf(size, start, has(roles, 'implementing')) AS routed_size,
		argMin(plan_advice, (tupleElement(plan_advice, 1) IS NULL, start, harness, session)) AS draw
	FROM writing ARRAY JOIN pulls AS number
	GROUP BY id, unresolved, number
),
landed AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, min(landed_at) AS landed_at
	FROM v_landed GROUP BY id, unresolved, number
),
escapes AS (
	SELECT l.id AS id, l.number AS number,
		countIf(b.at <= l.landed_at + INTERVAL 7 DAY AND l.landed_at <= b.escapes_until) > 0 AS escaped_7d,
		countIf(b.at <= l.landed_at + INTERVAL 28 DAY AND l.landed_at <= b.escapes_until) > 0 AS escaped_28d
	FROM landed AS l INNER JOIN v_breakage_links AS b ON b.repository_id = l.id AND b.culprit = l.number
	WHERE l.id != 0
	GROUP BY id, number
),
pulls AS (
	SELECT repository_id AS id, if(id = 0, repository, '') AS unresolved, number, title, quest, size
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
	coalesce(p.size, f.routed_size) AS size, w.harness AS harness, w.model AS model, w.effort AS effort,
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
	if(l.landed_at = toDateTime64(0, 3, 'UTC'), NULL, l.landed_at) AS landed_at,
	c.total_cost AS total_cost, c.total_cost_complete AS total_cost_complete,
	ifNull(landed_at <= now64(3) - INTERVAL 7 DAY, false)::Bool AS mature_7d, (mature_7d AND e.escaped_7d)::Bool AS escaped_7d,
	ifNull(landed_at <= now64(3) - INTERVAL 28 DAY, false)::Bool AS mature_28d, (mature_28d AND e.escaped_28d)::Bool AS escaped_28d
FROM v_pr_writers AS w
INNER JOIN firsts AS f ON (f.id, f.unresolved, f.number) = (w.id, w.unresolved, w.number)
LEFT JOIN builds AS b ON b.rev = f.draw.3
LEFT JOIN v_pr_rounds AS r ON (r.id, r.unresolved, r.number) = (w.id, w.unresolved, w.number)
LEFT JOIN pulls AS p ON (p.id, p.unresolved, p.number) = (w.id, w.unresolved, w.number)
LEFT JOIN landed AS l ON (l.id, l.unresolved, l.number) = (w.id, w.unresolved, w.number)
LEFT JOIN escapes AS e ON (e.id, e.number) = (w.id, w.number)
LEFT JOIN costs AS c ON (c.id, c.unresolved, c.number) = (w.id, w.unresolved, w.number)
COMMENT 'Dashboard: each written PR''s writer that ran (most writing spend), first arm, recorded plan-advice draw, fall-through, lifetime cost with later fixes, review rounds, first-round findings, and mature 7- and 28-day escapes';
