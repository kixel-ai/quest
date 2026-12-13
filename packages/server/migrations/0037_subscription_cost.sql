-- Effective API-value-per-dollar multipliers on $200/mo subscriptions (Claude Ultra, ChatGPT Pro 20x, Google AI
-- Ultra 20x), from https://mypriors.com/subsidies (2026-12-12). Models not listed yield NULL in subscription-effective
-- views so unmapped historical or pay-as-you-go models never mix API dollars into subscription-dollar sums.
-- Refresh when a vendor changes $200 plan quotas or preliminary readings (GPT-6.3 Astra, Gemini 4 Neon) mature.
CREATE OR REPLACE VIEW v_subscription_multipliers AS
SELECT map(
	'claude-opus-5-5', 66.07,
	'claude-sonnet-5-5', 66.07,
	'claude-haiku-5-5', 47.19,
	'claude-fable-5-2', 27.23,
	'claude-opus-5', 60.15,
	'claude-sonnet-5', 60.15,
	'claude-opus-4-8', 60.15,
	'claude-fable-5', 17.75,
	'claude-fable-5-1', 12.83,
	'gpt-6.3-astra', 45.94,
	'gpt-6.2-sol', 19.42,
	'gpt-6.2-astra', 15.31,
	'gpt-6.1-sol', 29.87,
	'gpt-6.1-terra', 28.02,
	'gpt-6-astra', 28.02,
	'gpt-6-sol', 32.34,
	'gpt-6-luna', 13.53,
	'gemini-4-neon', 48.04,
	'gemini-4-carbon', 41.71,
	'gemini-4-hydrogen', 41.71,
	'gemini-4', 41.71,
	'gemini-3.8-flash', 41.71
) AS multipliers
COMMENT 'API-value-per-dollar multipliers on $200/mo subscriptions by model ID (mypriors.com/subsidies, 2026-12-12)';

-- 0023's ui_spend with subscription-effective spend (sub_spend, attributed_sub_spend) alongside API list-price spend.
CREATE OR REPLACE VIEW ui_spend AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers
SELECT days, toDate(start) AS day, repository, role, harness, tupleElement(part, 1) AS model,
	tupleElement(part, 2) AS effort, host, uniqExactState(toString(harness), session) AS sessions_state,
	sum(tupleElement(part, 3)) AS spend, sumIf(tupleElement(part, 3), attributed) AS attributed_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS sub_spend,
	sumOrNullIf(tupleElement(part, 3) / multipliers[ifNull(tupleElement(part, 1), '')],
		attributed AND mapContains(multipliers, ifNull(tupleElement(part, 1), ''))) AS attributed_sub_spend,
	countIf(i = 1 AND NOT exact) AS incomplete_count, countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start, repository, role, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
		arrayConcat(
			arrayMap(m -> (tupleElement(m, 'model'), tupleElement(m, 'effort'), tupleElement(m, 'cost') * scale,
				tupleElement(m, 'complete')), models),
			[(NULL, NULL, greatest(0, cost - recorded), complete OR NOT priced_models)]
		) AS parts
	FROM v_priced_sessions
)
ARRAY JOIN parts AS part, arrayEnumerate(parts) AS i
ARRAY JOIN [1, 7, 30] AS days
WHERE start BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
	AND (i < length(parts) OR i = 1 OR tupleElement(part, 3) > 1e-9 OR NOT tupleElement(part, 4))
GROUP BY days, day, repository, role, harness, model, effort, host
COMMENT 'Dashboard: session API list-price and $200 subscription-effective spend per window, day, repository, role, harness, model, effort, and host';

-- 0023's ui_models with subscription-effective spend alongside API list-price spend.
CREATE OR REPLACE VIEW ui_models AS
WITH (SELECT multipliers FROM v_subscription_multipliers) AS multipliers
SELECT size, role, model, effort, sessions, cost AS spend_usd,
	if(mapContains(multipliers, ifNull(model, '')), cost / multipliers[ifNull(model, '')], NULL) AS sub_spend_usd,
	cost_complete AS spend_usd_complete, reviewed_pulls, rounds_per_pull,
	first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
FROM v_model_cells
COMMENT 'Dashboard: lifetime API list-price and $200 subscription-effective cost and quality by size, role, model, and effort';

-- 0023's ui_reviewers with subscription-effective cost alongside API list-price cost.
CREATE OR REPLACE VIEW ui_reviewers AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	(SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
posted AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_rounds FINAL
), outcomes AS (
	SELECT multiIf(p.id != 0, p.id, o.repository_id != 0, o.repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= o.named_at, aliases[o.repository]), 2)) AS id,
		if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
		o.round AS round, o.finding AS finding, argMax(o.outcome, o.ingested_at) AS outcome
	FROM finding_outcomes AS o FINAL
	LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
		= (o.repository, o.number, o.harness, o.session, o.round)
	GROUP BY id, unresolved, number, harness, session, round, finding
), by_round AS (
	SELECT id, unresolved, number, harness, session, round, count() AS settled,
		countIf(outcome = 'fixed') AS fixed, countIf(outcome = 'refuted') AS refuted
	FROM outcomes GROUP BY id, unresolved, number, harness, session, round
), rounds AS (
	SELECT *, multiIf(id = 0, repository, mapContains(names, id), names[id],
			holders[repository] IN (0, id), repository, concat(repository, ' (id ', toString(id), ')')) AS shown,
		count() OVER (PARTITION BY harness, session) AS session_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds
), reviewing AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions WHERE notEmpty(parent) AND role = 'reviewing'
), children AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost,
		min(cost_complete) AS cost_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
), unscoped AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
)
SELECT r.shown AS repository, s.size AS size, r.harness AS harness, r.model AS model, r.effort AS effort,
	r.seat AS seat, uniqExact((r.id, r.unresolved, r.number)) AS pr_count, sum(r.findings) AS finding_count, sum(o.fixed) AS fixed,
	sum(o.refuted) AS refuted, sum(o.settled) AS settled,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost,
	if(mapContains(multipliers, r.model), cost / multipliers[r.model], NULL) AS sub_cost
FROM rounds AS r LEFT JOIN by_round AS o USING (id, unresolved, number, harness, session, round)
LEFT JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.session AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.session AND u.id = r.id
	AND u.unresolved = r.unresolved
GROUP BY repository, size, harness, model, effort, seat
COMMENT 'Dashboard: lifetime reviewer rounds, findings, outcomes, API list-price cost, and $200 subscription-effective cost per repository and seat';

-- 0023's ui_prompt_cache adding gpt-6.3-astra at GPT-6.2 Astra's $7.6/1M cache-read delta.
CREATE OR REPLACE VIEW ui_prompt_cache AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names,
	map('gpt-6.3-astra', 7.6, 'gpt-6.2-astra', 7.6, 'gpt-6.2-sol', 1.9, 'gpt-6.1-sol', 1.9, 'gpt-6.1-terra', 0.95,
		'gpt-6-astra', 9., 'gpt-6-sol', 1.8, 'gpt-6-luna', 0.09, 'gpt-5.6-sol', 4.5, 'gpt-5.6-terra', 1.8,
		'gpt-5.6-luna', 0.18, 'gpt-5.5', 4.5, 'gpt-5.4', 2.25, 'gpt-5.3-codex', 1.575, 'gpt-5.2', 1.575) AS codex,
	map('claude-opus-5-5', 3.8, 'claude-sonnet-5-5', 1.9, 'claude-haiku-5-5', 0.09, 'claude-fable-5-2', 7.8,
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
