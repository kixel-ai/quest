-- The dashboard uses the same bounded reader as the CLI.
DROP USER IF EXISTS quest_grafana;
DROP SETTINGS PROFILE IF EXISTS quest_grafana;

ALTER TABLE app_repositories ADD COLUMN IF NOT EXISTS archived Bool DEFAULT false;

-- A completed listing, even one with no issues, establishes coverage. A newer
-- webhook wins over a listing still in flight. Renames never change the key.
CREATE TABLE IF NOT EXISTS issue_seeds (
	repository_id UInt64,
	began DateTime64(3, 'UTC'),
	issues Array(Tuple(number UInt32, title String, labels Array(String)))
) ENGINE = ReplacingMergeTree(began)
ORDER BY repository_id;

CREATE TABLE IF NOT EXISTS issue_updates (
	repository_id UInt64,
	number UInt32,
	title String,
	labels Array(String),
	open Bool,
	updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository_id, number);

CREATE OR REPLACE VIEW ui_open_issues AS
WITH changes AS (
	SELECT u.repository_id AS repository_id, u.number AS number, u.title AS title,
		u.labels AS labels, u.open AS open
	FROM issue_updates AS u FINAL INNER JOIN issue_seeds AS s FINAL ON s.repository_id = u.repository_id
	WHERE u.updated_at >= toStartOfSecond(s.began)
)
SELECT repository_id, i.number AS number, i.title AS title, i.labels AS labels
	FROM issue_seeds FINAL ARRAY JOIN issues AS i
	WHERE (repository_id, i.number) NOT IN (SELECT repository_id, number FROM changes)
UNION ALL
SELECT repository_id, number, title, labels FROM changes WHERE open;

-- Keep 0037's pricing and resolve each session before grouping so a reused name never inherits earlier spend.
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
	countIf(i = 1 AND NOT exact) AS incomplete_count, countIf(NOT tupleElement(part, 4)) AS incomplete_parts
FROM (
	WITH arrayAll(m -> tupleElement(m, 'complete'), models) AS priced_models,
		arraySum(m -> tupleElement(m, 'cost'), models) AS recorded, if(recorded > cost, cost / recorded, 1) AS scale
	SELECT harness, session, start,
		multiIf(mapContains(names, id), names[id], holders[posted] = 0, posted,
			concat(posted, ' (id ', toString(id), ')')) AS repository,
		role, host,
		notEmpty(pulls) OR notEmpty(ifNull(quest, '')) AS attributed,
		cost_complete AS exact,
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
