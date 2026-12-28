-- What these views and /api/health queries read before migrations 0019 to 0022, over quest_snapshots and sessions.raw,
-- for test/compaction.test.ts to hold the new ones to. Once one is meant to answer differently, drop its old view here.
CREATE OR REPLACE VIEW old_v_burndown AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
daily AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		toDate(pushed_at) AS day, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	GROUP BY repository_id, unresolved, day
),
counts AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, q.milestone AS milestone, d.day AS day,
		count() AS quests, countIf(q.state = 'ready') AS ready, countIf(q.state = 'claimed') AS claimed
	FROM daily AS d
	INNER JOIN quest_snapshots AS q FINAL
		ON q.repository_id = d.repository_id AND if(q.repository_id = 0, q.repository, '') = d.unresolved
			AND q.commit = d.commit AND q.pushed_at = d.at
	WHERE q.kind = 'quest'
	GROUP BY repository_id, unresolved, milestone, day
),
-- Every day with a push from each milestone's first, so a day it has no quests reads as 0 rather than missing.
grid AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, d.seen AS seen, f.milestone AS milestone,
		d.day AS day
	FROM daily AS d
	INNER JOIN (
		SELECT repository_id, unresolved, milestone, min(day) AS since FROM counts GROUP BY repository_id, unresolved, milestone
	) AS f ON f.repository_id = d.repository_id AND f.unresolved = d.unresolved
	WHERE d.day >= f.since
),
filled AS (
	SELECT g.repository_id AS repository_id, g.unresolved AS unresolved, g.seen AS seen, g.milestone AS milestone,
		g.day AS day, c.quests AS quests, c.ready AS ready, c.claimed AS claimed
	FROM grid AS g
	LEFT JOIN counts AS c ON c.repository_id = g.repository_id AND c.unresolved = g.unresolved
		AND c.milestone = g.milestone AND c.day = g.day
)
SELECT multiIf(repository_id = 0, seen, mapContains(names, repository_id), names[repository_id],
		holders[seen] IN (0, repository_id), seen, concat(seen, ' (id ', toString(repository_id), ')')) AS repository,
	milestone, day, quests, ready, claimed,
	toInt64(quests) - lagInFrame(toInt64(quests), 1, toInt64(quests)) OVER (PARTITION BY repository_id, unresolved, milestone ORDER BY day ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS delta
FROM filled
COMMENT 'Daily quest counts per milestone of unarchived repositories (days with a main push since its first), delta vs the previous such day';

CREATE OR REPLACE VIEW old_v_quests AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
latest AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, argMax(commit, pushed_at) AS commit,
		max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository_id, unresolved
)
SELECT
	multiIf(q.repository_id = 0, q.repository, mapContains(names, q.repository_id), names[q.repository_id],
			holders[q.repository] IN (0, q.repository_id), q.repository, concat(q.repository, ' (id ', toString(q.repository_id), ')')) AS repository,
	q.repository_id AS repository_id, q.path AS path, q.milestone AS milestone, q.title AS title, q.size AS size,
	q.kind AS kind, multiIf(q.scheduled_until > today(), 'scheduled',
		q.state_after_schedule = 'blocked', 'blocked', c.quest != '', 'claimed', q.state_after_schedule) AS state,
	q.requires AS requires, q.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', q.wait_items) AS maintainer_waiting,
	if(empty(q.wait_items), q.waits, arrayMap(w -> tupleElement(w, 'text'), q.wait_items)) AS waits,
	length(waits) AS waiting,
	state = 'claimed' AS claimed,
	if(claimed, c.claim_url, NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', q.commit, '/', q.path), NULL) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository_id = l.repository_id AND if(q.repository_id = 0, q.repository, '') = l.unresolved
	AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository_id = q.repository_id
	AND c.unresolved = if(q.repository_id = 0, q.repository, '') AND c.quest = q.path
WHERE q.repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
COMMENT 'Current quests per unarchived repository (latest main snapshot), by repository ID under its current name';

CREATE OR REPLACE VIEW old_v_milestones AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
past AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE pushed_at <= now64(3) - INTERVAL 7 DAY
		AND repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	GROUP BY repository_id, unresolved
),
before AS (
	SELECT p.repository_id AS repository_id, p.unresolved AS unresolved,
		multiIf(repository_id = 0, any(p.seen), mapContains(names, repository_id), names[repository_id],
			holders[any(p.seen)] IN (0, repository_id), any(p.seen), concat(any(p.seen), ' (id ', toString(repository_id), ')')) AS shown,
		q.milestone AS milestone, count() AS quests
	FROM quest_snapshots AS q FINAL
	INNER JOIN past AS p ON q.repository_id = p.repository_id AND if(q.repository_id = 0, q.repository, '') = p.unresolved
		AND q.commit = p.commit AND q.pushed_at = p.at
	WHERE q.kind = 'quest'
	GROUP BY repository_id, unresolved, milestone
),
now AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS shown, milestone,
		count() AS quests,
		countIf(state = 'ready') AS ready, countIf(state = 'claimed') AS claimed, countIf(state = 'waiting') AS waiting,
		countIf(state = 'blocked') AS blocked, countIf(state = 'scheduled') AS scheduled,
		countIf(size = 'XS') AS xs, countIf(size = 'S') AS s, countIf(size = 'M') AS m, countIf(size = 'L') AS l,
		countIf(size = 'XL') AS xl
	FROM old_v_quests
	WHERE kind = 'quest'
	GROUP BY repository_id, unresolved, milestone
),
-- Milestones then or now, so one emptied within the 7 days reads as 0 quests with its burn.
keys AS (
	SELECT repository_id, unresolved, milestone, any(shown) AS shown
	FROM (
		SELECT repository_id, unresolved, milestone, shown FROM now
		UNION ALL SELECT repository_id, unresolved, milestone, shown FROM before
	)
	GROUP BY repository_id, unresolved, milestone
)
SELECT k.shown AS repository, k.milestone AS milestone, n.quests AS quests, n.ready AS ready,
	n.claimed AS claimed, n.waiting AS waiting, n.blocked AS blocked, n.scheduled AS scheduled,
	n.xs AS xs, n.s AS s, n.m AS m, n.l AS l, n.xl AS xl,
	if(b.milestone = '', NULL, b.quests) AS quests_7d_ago,
	if(b.milestone = '', NULL, toInt64(b.quests) - toInt64(n.quests)) AS burned_7d
FROM keys AS k
LEFT JOIN now AS n ON n.repository_id = k.repository_id AND n.unresolved = k.unresolved AND n.milestone = k.milestone
LEFT JOIN before AS b ON b.repository_id = k.repository_id AND b.unresolved = k.unresolved AND b.milestone = k.milestone
COMMENT 'Current quest counts per milestone of unarchived repositories by state and size, with net 7-day burn';

CREATE OR REPLACE VIEW old_v_sessions AS
WITH source AS (
	-- What the host sent stands, and until the next refresh so does the role it guessed.
	SELECT s.* REPLACE (if(empty(s.pulls), a.pulls, s.pulls) AS pulls, if(s.role_explicit OR a.role = '', s.role, a.role) AS role),
		[if(s.role_explicit OR a.role = '', s.role, a.role)] AS roles
	FROM (
		-- Read the raw record before the join, which would otherwise hold a copy of every one.
		SELECT * REPLACE (if(notEmpty(experiments), experiments,
				if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS experiments),
			duration_ms, harness = 'claude' AND parent IS NULL AS resumable, [session] AS snapshots,
			(JSONExtract(raw, 'routing', 'planAdvice', 'Nullable(Bool)'), size, rules_version) AS plan_advice,
			(JSONLength(raw, 'routing', 'passed') > 0)::Bool AS fell_through
		FROM sessions FINAL
	) AS s LEFT JOIN session_attribution AS a ON a.harness = s.harness AND a.session = s.session
), grouped AS (
	SELECT *, [input_tokens, cache_write_tokens, cache_read_tokens, output_tokens] AS tokens,
		-- Holding another's tokens is transitive, so the last of these folds into none itself.
		arrayFilter(x -> (x.1, x.2, x.3) > (end, tokens, session) AND arrayAll((a, b) -> a >= b, x.2, tokens)
				AND if(resume_lineage != '' AND x.4 = resume_lineage, true, resume_lineage = '' AND x.1 > end),
			groupArray((end, tokens, session, resume_lineage)) OVER (PARTITION BY host, repository_id, if(repository_id = 0, repository, ''), start)
		) AS later,
		if(empty(later), session, tupleElement(arrayReduce('max', later), 3)) AS survivor
	FROM source WHERE resumable
), collapsed AS (
	SELECT *,
		argMaxIf(role, end, role != 'interactive') OVER resumes AS known_role,
		argMaxIf((size, model, effort), end, size IS NOT NULL OR model IS NOT NULL) OVER resumes AS route,
		argMinIf((arm, cohort), (end, session), arm IS NOT NULL) OVER resumes AS draw,
		-- A later snapshot can join an experiment that excluded this session at first.
		minMap(mapApply((k, v) -> (k, (v = 'excluded', end, session, v)), experiments)) OVER resumes AS draws,
		argMaxIf(rules_version, end, rules_version NOT IN ('', 'unknown')) OVER resumes AS known_rules,
		argMin(plan_advice, (tupleElement(plan_advice, 1) IS NULL, end, session)) OVER resumes AS first_advice,
		max(fell_through) OVER resumes AS ever_fell,
		max(cost) OVER resumes AS known_cost,
		groupUniqArrayArray(pulls) OVER resumes AS all_pulls,
		groupArray(session) OVER resumes AS all_snapshots,
		groupUniqArray(role) OVER resumes AS all_roles
	FROM grouped
	WINDOW resumes AS (PARTITION BY survivor)
), kept AS (
	SELECT * EXCEPT (tokens, later, survivor, known_role, route, draw, draws, known_rules, first_advice, ever_fell,
			known_cost, all_pulls, all_snapshots, all_roles)
		REPLACE (if(role = 'interactive' AND known_role != '', known_role, role) AS role,
			tupleElement(route, 1) AS size, tupleElement(route, 2) AS model, tupleElement(route, 3) AS effort,
			tupleElement(draw, 1) AS arm, tupleElement(draw, 2) AS cohort,
			mapApply((k, v) -> (k, tupleElement(v, 4)), draws) AS experiments,
			if(known_rules = '', rules_version, known_rules) AS rules_version,
			first_advice AS plan_advice, ever_fell AS fell_through,
			-- A lower bound never falls below what an earlier snapshot of the same requests already priced.
			if(complete, cost, known_cost) AS cost,
			arraySort(all_pulls) AS pulls, arraySort(all_snapshots) AS snapshots, arraySort(all_roles) AS roles)
	FROM collapsed WHERE session = survivor
	UNION ALL SELECT * FROM source WHERE NOT resumable
)
SELECT
	harness, session, parent, resume_lineage, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, empty_poll_turns, empty_poll_tokens, cost, complete, unpriced_codes, catalog_revision, start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	-- Only an older `quest` sent person waits, so none is unknown, not zero.
	if(arrayExists(w -> tupleElement(w, 'kind') = 'person', waits), arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits), NULL) AS person_wait_ms,
	models, waits, host, experiments, raw, timing, idle_ms, snapshots, roles, plan_advice, fell_through, ingested_at
FROM kept
COMMENT 'One row per agent session, collapsing cumulative Claude resume snapshots';

CREATE OR REPLACE VIEW old_v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM old_v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

CREATE OR REPLACE VIEW old_v_sized_sessions AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT s.* EXCEPT (size, number, unresolved), s.size AS routed_size,
	multiIf(s.size IS NOT NULL, s.size, q.quest_size IS NOT NULL, q.quest_size, p.pull_size) AS size,
	CAST(multiIf(s.size IS NOT NULL, 'routed', q.quest_size IS NOT NULL, 'quest', p.pull_size IS NOT NULL, 'pull', NULL)
		AS Nullable(Enum8('routed' = 1, 'quest' = 2, 'pull' = 3))) AS size_source
FROM (
	SELECT *, if(length(pulls) = 1, pulls[1], 0) AS number,
		if(repository_id != 0, repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM old_v_priced_sessions
) AS s
LEFT JOIN (
	SELECT repository_id AS pull_id, if(pull_id = 0, repository, '') AS pull_unresolved, number AS pull_number,
		quest AS pull_quest, size AS pull_size
	FROM v_pulls
) AS p ON p.pull_id = s.id AND p.pull_unresolved = s.unresolved AND p.pull_number = s.number
ASOF LEFT JOIN (
	SELECT repository_id AS tree_id, if(tree_id = 0, repository, '') AS tree_unresolved, commit AS tree_commit,
		pushed_at AS tree_pushed_at
	FROM quest_trees FINAL
) AS t ON t.tree_id = s.id AND t.tree_unresolved = s.unresolved AND s.start >= t.tree_pushed_at
LEFT JOIN (
	SELECT repository_id AS quest_id, if(quest_id = 0, repository, '') AS quest_unresolved, commit AS quest_commit,
		pushed_at AS quest_pushed_at, path AS quest_path, size AS quest_size
	FROM quest_snapshots FINAL
	WHERE kind = 'quest'
) AS q ON q.quest_id = s.id AND q.quest_unresolved = s.unresolved AND q.quest_commit = t.tree_commit
	AND q.quest_pushed_at = t.tree_pushed_at AND q.quest_path = coalesce(s.quest, p.pull_quest, '')
COMMENT 'Priced sessions with size resolved for spend: routed, else its quest''s size in the tree when it started, else its only PR''s size (size_source says which; routed_size keeps sessions.size; NULL when unknown or ambiguous)';

CREATE OR REPLACE VIEW old_ui_spend AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
	(SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT days, toDate(start) AS day, repository, role, size, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS sub_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		attributed AND mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS attributed_sub_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count,
	sumMapIf(mapFromArrays(reasons, arrayMap(x -> toUInt64(1), reasons)), i = 1 AND NOT exact) AS incomplete_reasons,
	countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start,
		multiIf(mapContains(names, id), names[id], holders[repository] = 0, repository,
			concat(repository, ' (id ', toString(id), ')')) AS repository,
		role, size, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		if(empty(unpriced_codes), ['unspecified'], unpriced_codes) AS reasons,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM old_v_sized_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, size, harness, model, effort, host
COMMENT 'Dashboard: session API list-price and $200 subscription-effective spend per window, day, repository, role, size (old_v_sized_sessions), harness, model, effort, and host';

CREATE OR REPLACE VIEW old_ui_ingestion_health AS
WITH (SELECT uniqExactIf(repository_id, admitted) FROM app_repositories FINAL) AS admitted,
	toDateTime64('2000-01-01', 3, 'UTC') AS live
SELECT days, stream,
	maxIf(at, at >= live) AS latest_at, maxIf(observed, at >= live) AS observed_at,
	if(stream = 'app_repositories', admitted, countIf(recent)) AS events,
	if(stream = 'queue_snapshots', countIf(recent AND empty), NULL) AS empty_events,
	multiIf(latest_at IS NULL, 'never-seen',
		stream != 'app_repositories' AND coalesce(observed_at, latest_at) < now64(3) - toIntervalDay(days), 'quiet',
		ifNull(empty_events > 0 AND empty_events = events, false), 'fresh (empty)',
		'fresh') AS status,
	multiIf(status = 'never-seen', 'Nothing has arrived since the stream began',
		status = 'quiet', 'Nothing observed in the window, as when no work ran',
		status = 'fresh (empty)', 'Recent polls found nothing queued',
		'') AS reason
FROM (
	SELECT stream, at, observed, empty, at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent, days
	FROM (
		SELECT arrayJoin(['alerts', 'sessions', 'review_runs', 'decisions', 'pulls', 'quest_trees', 'ci_runs', 'ci_stages',
			'queue_events', 'queue_snapshots', 'host_gate_runs', 'cache_savings', 'breakage_reports', 'app_repositories',
			'workflow_jobs', 'workflow_runs'])
			AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at, at AS observed,
			CAST(NULL, 'Nullable(Bool)') AS empty
		UNION ALL SELECT 'alerts', ingested_at, at, NULL FROM alerts FINAL
		UNION ALL SELECT 'sessions', ingested_at, end, NULL FROM sessions FINAL
		UNION ALL SELECT 'review_runs', ingested_at, NULL, NULL FROM review_runs FINAL
		UNION ALL SELECT 'decisions', ingested_at, at, NULL FROM decisions FINAL
		UNION ALL SELECT 'workflow_jobs', ingested_at, coalesce(completed_at, started_at, created_at), NULL FROM workflow_jobs FINAL
		UNION ALL SELECT 'workflow_runs', ingested_at, coalesce(updated_at, created_at), NULL FROM workflow_runs FINAL
		UNION ALL SELECT 'pulls', ingested_at, updated_at, NULL FROM pulls FINAL
		UNION ALL SELECT 'quest_trees', ingested_at, pushed_at, NULL FROM quest_trees FINAL
		UNION ALL SELECT 'ci_runs', ingested_at, ended_at, NULL FROM ci_runs FINAL
		UNION ALL SELECT 'ci_stages', ingested_at, started_at, NULL FROM ci_stages FINAL
		UNION ALL SELECT 'queue_events', ingested_at, at, NULL FROM queue_events FINAL
		UNION ALL SELECT 'queue_snapshots', ingested_at, at, empty(entries) FROM queue_snapshots FINAL
		UNION ALL SELECT 'host_gate_runs', ingested_at, end, NULL FROM host_gate_runs FINAL
		UNION ALL SELECT 'cache_savings', ingested_at, ifNull(at, toDateTime64(hour, 3, 'UTC')), NULL FROM cache_savings FINAL
		UNION ALL SELECT 'breakage_reports', ingested_at, at, NULL FROM breakage_reports FINAL
		UNION ALL SELECT 'app_repositories', at, at, NULL FROM app_repositories FINAL
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, stream
COMMENT 'Dashboard: each ingestion stream''s latest arrival and observation, arrivals per window, and status with its reason';

CREATE OR REPLACE VIEW old_ui_writer_pulls AS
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
	FROM old_v_sessions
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

CREATE OR REPLACE VIEW old_red_streaks AS
WITH completed AS (
	SELECT * FROM workflow_runs FINAL WHERE status = 'completed' AND event IN ('push', 'schedule')
), runs AS (
	SELECT * FROM (
		SELECT repository_id, run_id, run_attempt, name, workflow_path AS path, event AS trigger,
			head_branch AS branch, coalesce(updated_at, created_at) AS finished, url,
			conclusion IN ('failure', 'timed_out', 'startup_failure') AS red, conclusion = 'success' AS green
		FROM completed WHERE conclusion IS NOT NULL
		UNION ALL
		SELECT repository_id, run_id, run_attempt, any(workflow_name) AS name, any(workflow_path) AS path,
			any(event) AS trigger, any(head_branch) AS branch, max(completed_at) AS finished,
			extract(any(html_url), '^(.*/actions/runs/[0-9]+)') AS url,
			countIf(conclusion IN ('failure', 'timed_out')) > 0 AS red,
			NOT red AND countIf(conclusion = 'cancelled') = 0 AND countIf(conclusion = 'success') > 0 AS green
		FROM v_workflow_jobs
		WHERE workflow_name IS NOT NULL AND (repository_id, run_id, run_attempt) IN (
			SELECT repository_id, run_id, run_attempt FROM completed WHERE conclusion IS NULL
		)
		GROUP BY repository_id, run_id, run_attempt
	)
	ORDER BY run_attempt DESC
	LIMIT 1 BY repository_id, run_id
), settled AS (
	SELECT r.repository_id AS repository_id, r.run_id AS run_id, r.name AS name, r.trigger AS trigger,
		r.finished AS finished, r.url AS url, r.red AS red, r.green AS green, t.repository AS repository,
		coalesce(r.path, r.name, '') AS key,
		greatest(maxIf(run_id, green) OVER (PARTITION BY repository_id, key, trigger),
			if((repository_id, run_id, run_attempt) IN (SELECT repository_id, run_id, run_attempt FROM workflow_jobs),
				0, g.last)) AS last_green
	FROM runs AS r
	LEFT JOIN (
		SELECT repository_id, workflow_path AS path, max(run_id) AS last FROM workflow_runs FINAL
		WHERE status = 'completed' AND conclusion = 'success' GROUP BY repository_id, path
	) AS g ON r.repository_id = g.repository_id AND r.path = g.path
	INNER JOIN (
		SELECT n.repository_id AS repository_id, any(v.shown) AS repository, argMax(n.default_branch, n.at) AS trunk
		FROM repository_names AS n FINAL
		INNER JOIN v_repositories AS v ON n.repository_id = v.repository_id
		WHERE n.default_branch IS NOT NULL AND v.admitted AND NOT v.archived
		GROUP BY n.repository_id
	) AS t ON r.repository_id = t.repository_id
	WHERE (red OR green) AND (trigger = 'schedule' OR branch = trunk)
)
SELECT s.repository AS repository, s.workflow AS workflow, s.trigger AS event, s.failures AS failures,
	toUnixTimestamp64Milli(s.since) AS red_since, s.url AS url, q.quests AS quests
FROM (
	SELECT repository_id, any(repository) AS repository, ifNull(argMax(name, run_id), key) AS workflow, trigger,
		count() AS failures, argMin(finished, run_id) AS since, argMax(url, run_id) AS url, max(finished) AS latest,
		match(concat(workflow, ' ', key), '(?i)release|deploy') AS ships
	FROM settled WHERE red AND run_id > last_green
	GROUP BY repository_id, key, trigger
	HAVING (failures >= 2 OR ships)
		AND latest >= now64(3) - toIntervalDay(30)
) AS s
LEFT JOIN (
	SELECT repository_id, arraySort(groupArray((path, title, url))) AS quests FROM old_v_quests
	WHERE kind = 'quest' AND position(path, '/red/') > 0 GROUP BY repository_id
) AS q ON q.repository_id = s.repository_id
ORDER BY s.since, repository, workflow, event;

CREATE OR REPLACE VIEW old_unpriced_models AS
SELECT coalesce(nullIf(JSONExtractString(m, 'model'), ''), 'unknown') AS model,
	uniqExact(harness, session) AS sessions
FROM sessions FINAL ARRAY JOIN JSONExtractArrayRaw(raw, 'models') AS m
WHERE end > now64(3) - INTERVAL 1 DAY
	AND end <= now64(3) AND has(unpriced_codes, 'missing_catalog_rate') AND (harness, session) IN (SELECT harness, session FROM old_v_sessions WHERE end > now64(3) - INTERVAL 1 DAY
	AND end <= now64(3) AND has(unpriced_codes, 'missing_catalog_rate'))
	AND has(JSONExtract(m, 'unpricedCodes', 'Array(String)'), 'missing_catalog_rate')
GROUP BY model ORDER BY sessions DESC, model;
