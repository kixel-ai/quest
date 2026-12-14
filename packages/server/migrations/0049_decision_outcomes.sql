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
	FROM decisions FINAL
)
GROUP BY week, day, repository_id, repository, role, harness, model, effort, rules_version, category
COMMENT 'Daily decision counts. Divide outcomes by answered, and unasked by surfaced plus unasked across categories';

-- One row per ended PR and model, including a missing model for unexplained spend or absent telemetry.
CREATE OR REPLACE VIEW v_wasted_spend AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
ended AS (
	SELECT p.repository AS repository, p.repository_id AS repository_id, p.unresolved AS unresolved, p.number AS number,
		l.landed_at IS NOT NULL AS landed, coalesce(l.landed_at, p.closed_at, p.updated_at) AS ended_at
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_pulls) AS p
	LEFT JOIN (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, minOrNull(landed_at) AS landed_at
		FROM v_landed GROUP BY repository_id, unresolved, number
	) AS l USING (repository_id, unresolved, number)
	WHERE p.state = 'closed' OR l.landed_at IS NOT NULL
), parts AS (
	-- As in ui_spend, cap the parts at the session total and preserve any residual. Divide before exploding pulls.
	WITH arraySum(m -> m.cost, models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= named_at, aliases[repository]).2) AS id,
		if(id = 0, repository, '') AS unresolved, pulls, length(pulls) AS divisor,
		arrayConcat(arrayMap(m -> (m.model, m.cost * scale, m.complete), models),
			[(NULL, greatest(0, cost - recorded), complete OR NOT arrayAll(m -> m.complete, models))]) AS pieces
	FROM v_priced_sessions WHERE notEmpty(pulls)
), spend AS (
	SELECT id, unresolved, number, part.1 AS model, sum(part.2 / divisor) AS usd, min(part.3) AS priced
	FROM parts ARRAY JOIN pieces AS part, arrayEnumerate(pieces) AS i ARRAY JOIN pulls AS number
	WHERE i < length(pieces) OR i = 1 OR part.2 > 1e-9 OR NOT part.3
	GROUP BY id, unresolved, number, model
)
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number,
	p.ended_at AS ended_at, toMonday(p.ended_at) AS week, p.landed AS landed, s.model AS model,
	s.usd AS spend_usd, toBool(s.priced) AS spend_usd_complete,
	s.usd / nullIf(multipliers[ifNull(s.model, '')], 0) AS sub_spend_usd,
	toBool(s.priced AND sub_spend_usd IS NOT NULL) AS sub_spend_usd_complete
FROM ended AS p LEFT JOIN spend AS s ON p.repository_id = s.id AND p.unresolved = s.unresolved AND p.number = s.number
COMMENT 'Lifetime recorded spend per ended PR and model by outcome week. Count distinct PRs across models. Missing sessions are incomplete';
