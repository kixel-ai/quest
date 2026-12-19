ALTER TABLE sessions ADD COLUMN IF NOT EXISTS empty_poll_turns Nullable(UInt64)
	COMMENT 'Idle Codex write_stdin responses. NULL when unmeasured.';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS empty_poll_tokens Nullable(UInt64)
	COMMENT 'Input tokens on idle polls, including cache reads once. NULL when unmeasured.';

CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	rules_version, breaker_verdict, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens,
	empty_poll_turns, empty_poll_tokens, cost, complete, unpriced_codes, catalog_revision, start, end, duration_ms,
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

-- Refresh the columns captured by SELECT * in dependent views.
CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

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
