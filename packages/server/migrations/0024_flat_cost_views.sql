-- ClickHouse inlines a view or CTE at each reference and plans every copy, so planning, not reading, dominated the
-- cost views even on an empty store: v_pr_cost expanded its fix spend, and with it v_breakages, twice, and
-- ui_quest_cost expanded v_pr_cost twice. Each now names v_breakages and v_pr_cost once, with the same output.

-- 0017's v_pr_cost, its keys gathered by one GROUP BY over spend and fix spend instead of a DISTINCT key list joined
-- back to both. A key's missing side adds zeros and an empty name, as its LEFT JOIN defaults did.
CREATE OR REPLACE VIEW v_pr_cost AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
spend AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, count() AS sessions,
		any(repository) AS seen, sum(cost) AS spent, countIf(NOT cost_complete) AS incomplete,
		sumIf(cost, role IN ('planning', 'implementing')) AS writing_cost,
		sumIf(cost, role IN ('reviewing', 'classifying')) AS review_cost,
		sumIf(cost, role = 'iterating') AS iterate_cost,
		sumIf(cost, role NOT IN ('planning', 'implementing', 'reviewing', 'classifying', 'iterating')) AS other_cost
	FROM v_session_pulls
	GROUP BY repository_id, unresolved, number
),
-- Distinct culprit-fix pairs: one fix closing several incidents of a culprit counts once.
named AS (
	SELECT repository_id, culprit, fix_repository_id, fix,
		count() OVER (PARTITION BY fix_repository_id, fix) AS culprits
	FROM (SELECT DISTINCT repository_id, culprit, fix_repository_id, fix FROM v_breakages WHERE fix != 0 AND culprit != 0)
),
fixes AS (
	SELECT n.repository_id AS repository_id, '' AS unresolved, n.culprit AS number, count() AS fixes,
		sum(s.spent / n.culprits) AS fix_cost,
		-- A fix with no recorded sessions yet has unknown spend, not $0.
		countIf(s.sessions = 0 OR s.incomplete > 0) AS incomplete_fixes
	FROM named AS n
	LEFT JOIN spend AS s ON s.repository_id = n.fix_repository_id AND s.unresolved = '' AND s.number = n.fix
	GROUP BY repository_id, number
),
-- Each key holds at most one spend row and one fix row.
costs AS (
	SELECT repository_id, unresolved, number, sum(sessions) AS sessions, max(seen) AS seen, sum(spent) AS spent,
		sum(incomplete) AS incomplete, sum(writing_cost) AS writing_cost, sum(review_cost) AS review_cost,
		sum(iterate_cost) AS iterate_cost, sum(other_cost) AS other_cost, sum(fixes) AS fixes, sum(fix_cost) AS fix_cost,
		sum(incomplete_fixes) AS incomplete_fixes
	FROM (
		SELECT repository_id, unresolved, number, sessions, seen, spent, incomplete, writing_cost, review_cost,
			iterate_cost, other_cost, toUInt64(0) AS fixes, toFloat64(0) AS fix_cost, toUInt64(0) AS incomplete_fixes
		FROM spend
		UNION ALL
		SELECT repository_id, unresolved, number, 0, '', 0, 0, 0, 0, 0, 0, fixes, fix_cost, incomplete_fixes FROM fixes
	)
	GROUP BY repository_id, unresolved, number
)
SELECT
	-- An ID no evidence names, as a session's sender may carry, shows under the name its sessions gave, marked with its
	-- ID while another holds that name.
	multiIf(c.repository_id = 0, c.unresolved, mapContains(names, c.repository_id), names[c.repository_id],
		holders[c.seen] IN (0, c.repository_id), c.seen, concat(c.seen, ' (id ', toString(c.repository_id), ')'))
		AS repository, c.repository_id AS repository_id, c.number AS number,
	nullIf(p.title, '') AS title, nullIf(p.state, '') AS state, p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	c.sessions AS sessions, c.spent AS cost, c.writing_cost AS writing_cost, c.review_cost AS review_cost,
	c.iterate_cost AS iterate_cost, c.other_cost AS other_cost,
	c.fixes AS fixes, c.fix_cost AS fix_cost, c.spent + c.fix_cost AS total_cost,
	-- A culprit known only through a fix has no recorded spend of its own, so its spend is a lower bound.
	(c.sessions > 0 AND c.incomplete = 0)::Bool AS cost_complete, (c.incomplete_fixes = 0)::Bool AS fix_cost_complete,
	(cost_complete AND fix_cost_complete)::Bool AS total_cost_complete
FROM costs AS c
LEFT JOIN v_pulls AS p ON p.repository_id = c.repository_id AND if(p.repository_id = 0, p.repository, '') = c.unresolved
	AND p.number = c.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost, by repository ID across its names';

-- 0023's ui_quest_cost, reading v_pr_cost once: a PR whose own row names a quest charges it, and sessions on a PR
-- naming none charge their quests, with its fix spend as before. The two sides share no key, so one full join serves
-- both, and an unmatched side keeps its LEFT JOIN defaults.
DROP VIEW IF EXISTS ui_quest_cost;
CREATE OR REPLACE VIEW ui_quest_cost AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders, unmatched AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, assumeNotNull(quest) AS path, any(repository) AS seen,
		sum(cost / greatest(length(pulls), 1)) AS direct, min(cost_complete) AS direct_complete,
		count() OVER (PARTITION BY id, unresolved, number) AS paths
	FROM v_priced_sessions LEFT ARRAY JOIN pulls AS number
	WHERE notEmpty(quest)
	GROUP BY id, unresolved, number, path
	HAVING (id, unresolved, number) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), number FROM v_pulls WHERE notEmpty(quest)
	)
)
SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd,
	min(direct_complete) AS spend_usd_complete, min(followup_complete) AS fix_usd_complete,
	(spend_usd_complete AND fix_usd_complete)::Bool AS total_usd_complete
FROM (
	SELECT
		-- A path marks an unmatched session group; v_pr_cost's own quest marks a matched PR.
		if(empty(u.path), p.repository, multiIf(u.id = 0, u.unresolved, mapContains(names, u.id), names[u.id],
			holders[u.seen] IN (0, u.id), u.seen, concat(u.seen, ' (id ', toString(u.id), ')'))) AS repository,
		if(empty(u.path), assumeNotNull(p.quest), u.path) AS quest,
		if(empty(u.path), p.cost, u.direct) AS direct,
		-- Each unmatched PR's fix charge belongs to its one known quest. With conflicting paths only the PR total is
		-- attributable; each candidate quest keeps its known charges and a lower bound.
		if(empty(u.path), p.fix_cost, if(u.paths = 1, p.fix_cost, 0)) AS followup,
		if(empty(u.path), p.cost_complete, u.direct_complete) AS direct_complete,
		if(empty(u.path), p.fix_cost_complete,
			(p.fixes = 0 OR (p.fix_cost_complete AND (u.paths = 1 OR p.fix_cost = 0)))::Bool) AS followup_complete
	FROM v_pr_cost AS p
	FULL JOIN unmatched AS u
		ON p.repository_id = u.id AND if(p.repository_id = 0, p.repository, '') = u.unresolved AND p.number = u.number
	WHERE notEmpty(u.path) OR notEmpty(p.quest)
)
GROUP BY repository, quest
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';
