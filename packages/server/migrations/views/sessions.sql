-- Claude Code can resume a session by rewriting its whole transcript under a new ID, unmarked, and removing the old
-- file, so token-max prices the copied prefix again. Such top-level snapshots share a millisecond start and grow in end
-- and cost; only the last counts. A role is kept by ID, so a last one with none takes its predecessor's. token-max gives a marked fork its own requests and start, so forks never collapse.
-- Parallel agy advisors share whole-second starts without sharing requests.
CREATE OR REPLACE VIEW v_sessions AS
WITH source AS (
	SELECT *, duration_ms, harness = 'claude' AND parent IS NULL AS resumable
	FROM sessions FINAL
), snapshot AS (
	SELECT *, row_number() OVER (snapshots ORDER BY end DESC, cost DESC, session DESC) = 1 AS latest,
		min(end) OVER snapshots = max(end) OVER snapshots
			OR min(cost) OVER snapshots = max(cost) OVER snapshots
			OR argMax(cost, end) OVER snapshots < max(cost) OVER snapshots AS unrelated,
		argMaxIf(role, end, role != 'interactive') OVER snapshots AS known_role
	FROM source WHERE resumable
	WINDOW snapshots AS (PARTITION BY host, repository_id, repository, start)
), kept AS (
	SELECT * EXCEPT (latest, unrelated, known_role)
		REPLACE (if(role = 'interactive' AND NOT unrelated AND known_role != '', known_role, role) AS role)
	FROM snapshot WHERE latest OR unrelated
	UNION ALL SELECT * FROM source WHERE NOT resumable
)
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, empty_poll_turns, empty_poll_tokens, cost, complete, unpriced_codes, catalog_revision, start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	-- Only an older `quest` sent person waits, so none is unknown, not zero.
	if(arrayExists(w -> tupleElement(w, 'kind') = 'person', waits), arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits), NULL) AS person_wait_ms,
	models, waits, host,
	if(notEmpty(experiments), experiments, if(cohort IS NOT NULL AND arm IS NOT NULL, map(assumeNotNull(cohort), assumeNotNull(arm)), map())) AS experiments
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

-- 0023's ui_prompt_cache adding gpt-6.3-astra at GPT-6.2 Astra's $7.6/1M cache-read delta.
CREATE OR REPLACE VIEW ui_prompt_cache AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.3-astra', 7.6, 'gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-6', 3.8, 'claude-sonnet-5-6', 1.9, 'claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
		'claude-opus-4-8', 4.5, 'claude-opus-4-7', 4.5, 'claude-opus-4-6', 4.5,
		'claude-opus-4-5', 4.5, 'claude-opus-4-5-20251101', 4.5, 'claude-sonnet-4-6', 2.7,
		'claude-haiku-4-5', 0.9, 'claude-haiku-4-5-20251001', 0.9) AS claude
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
		multiIf(harness = 'codex', codex[ifNull(m.model, '')], harness = 'claude', claude[ifNull(m.model, '')], 0) AS rate
	FROM sessions FINAL ARRAY JOIN models AS m WHERE m.cache_read > 0 AND end >= now64(3) - INTERVAL 30 DAY AND end <= now64(3)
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
	FROM sessions FINAL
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
