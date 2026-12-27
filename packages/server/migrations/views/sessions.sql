-- Which PRs each session worked on and what it did for them, where its host could not say: a branch may head its PR only
-- after the session was sent. session_attribution keeps the result, refreshed every minute, so no reader repeats this.
--
-- A session's own PR heads the branch it reached last that heads one, which must come from the repository the session
-- pushed to and not have closed before it got there. Such PRs from two repositories name neither, since a checkout of
-- both cannot say whose branch it was on. The oldest wins otherwise. A session under a review keeps the review's target
-- whatever its checkout heads.
--
-- One without its own takes those of its descendants, else those its nearest ancestor with any has. PR numbers only mean
-- something within a repository, so neither crosses into another.
CREATE OR REPLACE VIEW v_session_attribution AS
WITH RECURSIVE (SELECT aliases FROM v_alias_lookup) AS aliases,
	(name, at) -> tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[name]), 2) AS resolve,
source AS (
	SELECT harness, session, host, ifNull(parent, '') AS parent, ifNull(branch, '') AS last_branch, pulls, role, role_explicit,
		reached_branches, start, named_at,
		(if(repository_id != 0, repository_id, resolve(repository, named_at)) AS id, if(id = 0, repository, '')) AS base
	FROM sessions FINAL
), heads AS (
	SELECT (repository_id, if(repository_id = 0, repository, '')) AS base, number, head_ref, head_repository,
		head_repository_id, opened_at, closed_at
	FROM pulls FINAL
), matched AS (
	SELECT harness, session, argMax(number, (last, -place)) AS number
	FROM (
		SELECT harness, session, reached.last AS last, toInt64(place) AS place, assumeNotNull(reached.pull) AS number
		FROM source ARRAY JOIN reached_branches AS reached, arrayEnumerate(reached_branches) AS place
		WHERE empty(pulls) AND reached.pull IS NOT NULL
		UNION ALL
		SELECT r.harness, r.session, r.last, min(r.place), argMin(h.number, (h.opened_at, h.number))
		FROM (
			SELECT harness, session, base, reached.name AS name, reached.first AS first, reached.last AS last,
				reached.head_repository AS pushed, resolve(pushed, named_at) AS pushed_id, toInt64(place) AS place
			FROM source ARRAY JOIN reached_branches AS reached, arrayEnumerate(reached_branches) AS place
			WHERE empty(pulls) AND reached.pull IS NULL AND name NOT IN ('main', 'master', 'stable')
		) AS r INNER JOIN heads AS h ON h.base = r.base AND h.head_ref = r.name
		WHERE (h.closed_at IS NULL OR h.closed_at >= r.first)
			AND if(h.head_repository_id != 0 AND r.pushed_id != 0, h.head_repository_id = r.pushed_id, h.head_repository = r.pushed)
		GROUP BY r.harness, r.session, r.name, r.first, r.last
		HAVING uniqExact(if(h.head_repository_id != 0, toString(h.head_repository_id), h.head_repository)) = 1
	)
	GROUP BY harness, session
), nodes AS (
	SELECT s.harness AS harness, s.session AS session, s.base AS base, s.pulls AS sent, s.role AS role,
		s.role_explicit AS explicit, s.start AS start, if(notEmpty(sent) OR m.number = 0, sent, [m.number]) AS candidate,
		if(h.head_ref = '', s.last_branch, h.head_ref) AS branch, if(h.number = 0, NULL, h.opened_at) AS opened_at
	FROM source AS s
	LEFT JOIN matched AS m ON m.harness = s.harness AND m.session = s.session
	LEFT JOIN heads AS h ON h.base = s.base AND h.number = if(notEmpty(s.pulls), s.pulls[1], m.number)
), lineage AS (
	SELECT harness, host, session, session AS node, parent, base, true AS unbroken, [session] AS path FROM source
	UNION ALL
	-- Reported lineage may loop, and nothing bounds its depth.
	SELECT l.harness, l.host, l.session, s.session, s.parent, l.base, l.unbroken AND s.base = l.base, arrayPushBack(l.path, s.session)
	FROM lineage AS l INNER JOIN source AS s ON s.harness = l.harness AND s.host = l.host AND s.session = l.parent
	WHERE l.parent != '' AND NOT has(l.path, s.session) AND length(l.path) < 64
), chains AS (
	SELECT harness, session, arraySort(x -> x.depth, groupArray(CAST(
			(length(l.path), l.node, l.unbroken, n.base, n.sent, n.candidate, n.role, n.explicit, n.start, n.opened_at, n.branch),
			'Tuple(depth UInt64, node String, unbroken Bool, base Tuple(UInt64, String), sent Array(UInt32), candidate Array(UInt32),
				role String, explicit Bool, start DateTime64(3, \'UTC\'), opened_at Nullable(DateTime64(3, \'UTC\')), branch String)'))) AS chain,
		arrayMap(i -> if(arrayExists(above -> above.explicit AND above.role IN ('reviewing', 'advising'), arraySlice(chain, i + 1)),
			chain[i].sent, chain[i].candidate), arrayEnumerate(chain)) AS owns
	FROM lineage AS l INNER JOIN nodes AS n ON n.harness = l.harness AND n.session = l.node
	GROUP BY l.harness AS harness, l.session AS session
), hops AS (
	SELECT harness, session, hop, own,
		arraySort(groupUniqArrayArray(if(hop.depth > 1 AND hop.base = chain[1].base, owns[1], [])) OVER (PARTITION BY harness, hop.node)) AS below,
		multiIf(match(hop.branch, '^quest-(plan|import)/'), 'planning',
			notEmpty(own) AND hop.opened_at IS NOT NULL, if(hop.start < hop.opened_at, 'implementing', 'iterating'),
			startsWith(hop.branch, 'quest/'), 'implementing', notEmpty(own), 'iterating',
			notEmpty(below), 'coordinating', 'interactive') AS implied
	FROM chains ARRAY JOIN chain AS hop, owns AS own
), resolved AS (
	SELECT harness, session, arraySort(x -> x.1, groupArray((hop.depth, own, below, hop.unbroken, hop.explicit, hop.role, implied))) AS line,
		arrayFirst(x -> notEmpty(x.2) OR notEmpty(x.3), line) AS from,
		multiIf(notEmpty(from.2), from.2, from.3) AS found,
		if(from.4, found, []) AS pulls,
		-- A sub-agent works for its parent, unless that parent hands out whole PRs.
		arrayFold((above, x) -> multiIf(x.5, x.6, above NOT IN ('', 'coordinating'), above, x.7), arrayReverse(line), '') AS role
	FROM hops GROUP BY harness, session
)
SELECT r.harness AS harness, r.session AS session, r.pulls AS pulls, r.role AS role
FROM resolved AS r INNER JOIN source AS s ON s.harness = r.harness AND s.session = r.session
WHERE NOT s.role_explicit OR (empty(s.pulls) AND notEmpty(r.pulls))
COMMENT 'The PRs and role of each session whose host could not name them, from its branches and lineage; read v_sessions';

-- Claude Code can resume a session by rewriting its whole transcript under a new ID, unmarked, and removing the old
-- file, so token-max prices the copied prefix again. Each snapshot folds into the last one on its host and repository
-- that has its start, ended later, and holds at least as many tokens of every kind. Cost can fall when a catalog
-- reprices the prefix or cannot price it. The repository is its ID, which a rename keeps, or its name without one.
-- A shared lineage distinguishes resumes from parallel sessions starting in the same millisecond, even where both ended
-- together. A host sends none until it upgrades, so an empty one also folds into a known one, never the reverse.
-- Resumes that diverged from one snapshot each stay, and what they copied folds into the last alone.
-- Parallel agy advisors share whole-second starts without sharing requests.
-- Quest keeps routing and roles by ID, so the last snapshot takes what it lacks from those before it: the latest role,
-- route and rules version, the earliest experiment draws, and every PR. `snapshots` and `roles` keep every ID and role
-- the session had, for joins on an earlier ID and for work done before its role changed.
CREATE OR REPLACE VIEW v_sessions AS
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

CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

-- Each session's share of cost on each PR it worked on, by the repository ID its sender carried, else the one its name
-- resolved to when it was read.
CREATE OR REPLACE VIEW v_session_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	s.harness AS harness, s.session AS session, s.repository AS repository,
	if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS repository_id,
	arrayJoin(s.pulls) AS number, s.cost / length(s.pulls) AS cost, s.cost_complete AS cost_complete, s.role AS role,
	s.size AS size, s.model AS model, s.effort AS effort, s.arm AS arm, s.cohort AS cohort, s.start AS start, s.end AS end,
	s.host AS host
FROM v_priced_sessions AS s
WHERE notEmpty(s.pulls)
COMMENT 'One row per (session, PR), cost = the session''s share on that PR; repository_id is 0 for a name no evidence resolves';

-- Each model's list price for input less its price for a cache read, per million tokens (https://models.dev), whichever
-- harness ran it.
CREATE OR REPLACE VIEW ui_prompt_cache AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.3-astra', 7.6, 'gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575,
		'claude-opus-5-6', 3.8, 'claude-sonnet-5-6', 1.9, 'claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9,
		'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8, 'claude-fable-5-1', 9.75, 'claude-fable-5', 9.,
		'claude-opus-5', 4.5, 'claude-sonnet-5', 1.8, 'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5,
		'claude-opus-4-6', 4.5, 'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9,
		'gemini-4-neon', 2.85, 'gemini-4-carbon', 3.8, 'gemini-4-hydrogen', 1.425) AS rates,
	-- Google halves both Flash models' prices through 2026 (https://ai.google.dev/gemini-api/docs/pricing).
	(model, at) -> if(model IN ('gemini-3.8-flash', 'gemini-3.6-flash'),
		if(at < toDateTime64('2027-01-01', 3, 'UTC'), 0.675, 1.35), rates[model]) AS saved
SELECT days, host, id AS repository_id,
	multiIf(id = 0, unresolved, mapContains(names, id), names[id], concat(argMax(posted, end), ' (id ', toString(id), ')'))
		AS repository,
	harness, model, sum(read_tokens) AS cache_read_tokens,
	sumIf(read_tokens, rate = 0) AS unpriced_cache_read_tokens,
	sumOrNullIf(read_tokens * rate / 1000000, rate > 0) AS estimated_savings_usd,
	sumIf(read_tokens, rate = 0) = 0 AS estimated_savings_usd_complete
FROM (
	SELECT end, host, repository AS posted,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, posted, '') AS unresolved, harness, m.model AS model, m.cache_read AS read_tokens,
		saved(ifNull(m.model, ''), end) AS rate
	FROM v_sessions ARRAY JOIN models AS m WHERE m.cache_read > 0 AND end >= now64(3) - INTERVAL 30 DAY AND end <= now64(3)
) ARRAY JOIN [1, 7, 30] AS days
WHERE end >= now64(3) - toIntervalDay(days)
GROUP BY days, host, id, unresolved, harness, model
COMMENT 'Dashboard: cached input tokens and estimated savings per window, host, repository ID, harness and model';

-- Keep days for partial weeks. Sum the counts before computing rates, especially across categories:
-- local choices never carry the category of a surfaced question.
CREATE OR REPLACE VIEW v_decision_convergence AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT toMonday(at) AS week, toDate(at) AS day, id AS repository_id,
	multiIf(mapContains(names, id), names[id], holders[posted] = 0, posted, concat(posted, ' (id 0)')) AS repository,
	role, harness, model, effort, rules_version, category,
	countIf(asked) AS surfaced, countIf(asked AND answer IS NOT NULL) AS answered,
	countIf(asked AND answer = 'agreed') AS agreed, countIf(asked AND answer = 'other-option') AS other_option,
	countIf(asked AND answer = 'override') AS override, countIf(NOT asked) AS unasked
FROM (
	SELECT repository AS posted, tupleElement(arrayLast(x -> x.1 <= at, aliases[repository]), 2) AS id,
		at, role, harness, model, effort, rules_version, category, surfaced AS asked, answer
	FROM (
		SELECT *, row_number() OVER (PARTITION BY repository, harness, session, dialog_id ORDER BY ordinal) AS place
		FROM decisions FINAL
	)
	-- A resumed or forked session's transcript repeats its parent's dialogs, so count each question of a dialog once.
	ORDER BY at, session
	LIMIT 1 BY repository, harness, place, ifNull(dialog_id, concat(session, ' ', toString(asked), ' ', toString(ordinal)))
)
GROUP BY week, day, repository_id, repository, role, harness, model, effort, rules_version, category
COMMENT 'Daily decision counts, each question of a dialog once across resumed sessions. Divide outcomes by answered, and unasked by surfaced plus unasked across categories';

-- Each priced session with its size for spend: its coordinator-routed size where `quest records route` recorded one
-- (a reviewer's is its review level), else its quest's size in the latest default-branch tree at or before the session
-- started (so a later resize or deletion never rewrites it), else its only PR's `## Models` size. The quest is the
-- session's own, else its only PR's. sessions.size stays routed-only, so routing and experiment denominators
-- (v_model_cells, ui_writer_pulls) never count these inferred sizes.
CREATE OR REPLACE VIEW v_sized_sessions AS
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
	FROM v_priced_sessions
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

CREATE OR REPLACE VIEW v_model_durations AS
SELECT model, countIf(recent) AS recent_sessions, countIf(NOT recent) AS baseline_sessions,
	quantileExactInclusiveOrNullIf(0.5)(duration_ms, recent) AS recent_p50,
	quantileExactInclusiveOrNullIf(0.9)(duration_ms, recent) AS recent_p90,
	quantileExactInclusiveOrNullIf(0.5)(duration_ms, NOT recent) AS baseline_p50,
	quantileExactInclusiveOrNullIf(0.9)(duration_ms, NOT recent) AS baseline_p90,
	max(end) AS latest_at
FROM (
	SELECT model, end, duration_ms, end >= now64(3) - INTERVAL 2 HOUR AS recent
	FROM v_sessions
	WHERE model IS NOT NULL AND end >= now64(3) - INTERVAL 7 DAY - INTERVAL 2 HOUR AND end <= now64(3)
)
GROUP BY model
COMMENT 'Each model''s session durations over the last 2 hours against the 7 days before them';

-- A tie prefers the row not reported gone, so a wrong host's report that beat the take here never marks its owner.
CREATE OR REPLACE VIEW v_hold_owners AS
SELECT repository_id, number, key, owner.1 AS harness, owner.2 AS session, owner.3 AS person, owner.4 AS host,
	owner.5 AS at, owner.6 AS gone_at
FROM (
	SELECT repository_id, number, key,
		argMax((harness, session, person, host, at, gone), (at, isNull(gone), harness, session, person, host)) AS owner
	FROM (SELECT * EXCEPT gone_at, if(gone_at >= at, gone_at, NULL) AS gone FROM holds FINAL)
	GROUP BY repository_id, number, key
)
COMMENT 'Each PR hold''s newest owner; a NULL gone_at means unknown, never alive';
