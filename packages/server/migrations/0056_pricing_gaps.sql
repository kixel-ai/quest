ALTER TABLE sessions ADD COLUMN IF NOT EXISTS unpriced_codes Array(String) COMMENT 'Distinct token-max pricing gaps across models. Empty when none reported.';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS catalog_revision Nullable(String) COMMENT 'Digest of token-max pricing rules and rates, null for older senders.';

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
	models, waits, host
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

-- Count each code once on the same part as incomplete_count. Unread lines and older senders can leave no code.
CREATE OR REPLACE VIEW ui_spend AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	(SELECT holders FROM v_repository_lookup) AS holders
SELECT days, toDate(start) AS day, repository, role, harness, tupleElement(part, 1) AS model,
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
		multiIf(mapContains(names, id), names[id], holders[posted] = 0, posted,
			concat(posted, ' (id ', toString(id), ')')) AS repository,
		role, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		if(empty(unpriced_codes), ['unspecified'], unpriced_codes) AS reasons,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM (
		SELECT *, repository AS posted,
			if(repository_id != 0, repository_id,
				tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
		FROM v_priced_sessions
	)
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, harness, model, effort, host
COMMENT 'Dashboard: session API list-price and $200 subscription-effective spend per window, day, repository, role, harness, model, effort, and host';
