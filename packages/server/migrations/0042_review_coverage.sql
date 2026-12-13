-- A queue landing can move a PR's branch past the head the queue tested and its review passed, so GitHub's head_sha
-- alone drops landed PRs whose review names the tested head. v_landed now carries that tested head: a GitHub-merged
-- PR's latest queue landing on its base, else NULL, and a queue-landed closed PR's landed candidate, which is its head.
CREATE OR REPLACE VIEW v_landed AS
SELECT p.repository AS repository, p.repository_id AS repository_id, p.number AS number, p.title AS title,
	p.quest AS quest, p.head_sha AS head_sha, q.candidate AS tested_head, p.body AS body,
	assumeNotNull(p.merged_at) AS landed_at
FROM v_pulls AS p LEFT JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number,
		toNullable(argMax(candidate, at)) AS candidate
	FROM queue_landings FINAL
	GROUP BY repository_id, unresolved, base, number
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number)
	= (q.repository_id, q.unresolved, q.base, q.number)
WHERE p.state = 'merged' AND p.merged_at IS NOT NULL
UNION ALL
SELECT p.repository, p.repository_id, p.number, p.title, p.quest, p.head_sha, toNullable(q.candidate), p.body,
	q.at AS landed_at
FROM v_pulls AS p INNER JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number, candidate, at
	FROM queue_landings FINAL
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number, p.head_sha)
	= (q.repository_id, q.unresolved, q.base, q.number, q.candidate)
WHERE p.state = 'closed'
COMMENT 'Landed PRs, their GitHub merge or trusted queue landing time, and the head the queue tested (`tested_head`, NULL when no queue landing is recorded)';

-- Each landed PR's review coverage: the head its passing or accepted review names, preferring the tested head.
CREATE OR REPLACE VIEW v_pr_review_coverage AS
WITH heads AS (
	SELECT id, unresolved, number, head, argMax(tier, ingested_at) AS tier
	FROM v_review_runs
	WHERE outcome IN ('passed', 'passed with no local reviewer', 'findings accepted')
	GROUP BY id, unresolved, number, head
), reviews AS (
	SELECT id, unresolved, number, mapFromArrays(groupArray(head), groupArray(toString(tier))) AS tiers
	FROM heads GROUP BY id, unresolved, number
)
SELECT l.repository AS repository, l.repository_id AS repository_id, l.unresolved AS unresolved, l.number AS number,
	l.title AS title, l.quest AS quest, l.head_sha AS head_sha, l.tested_head AS tested_head, l.landed_at AS landed_at,
	CAST(multiIf(
		l.tested_head IS NOT NULL AND mapContains(r.tiers, assumeNotNull(l.tested_head)), 'tested',
		mapContains(r.tiers, l.head_sha), 'head',
		notEmpty(r.tiers), 'earlier',
		'none'
	), 'Enum8(\'tested\' = 1, \'head\' = 2, \'earlier\' = 3, \'none\' = 4)') AS matched,
	multiIf(matched = 'tested', l.tested_head, matched = 'head', toNullable(l.head_sha), NULL) AS reviewed_head,
	if(isNull(reviewed_head), NULL, nullIf(r.tiers[assumeNotNull(reviewed_head)], '')) AS tier
FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_landed) AS l
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, l.unresolved, l.number)
COMMENT 'Each landed PR once per landing with the head its passing or accepted review names: `tested` (the queue-tested head), `head` (GitHub''s head), `earlier` (only other heads passed), or `none`; `reviewed_head` and its run''s `tier` are NULL unless tested or head matched, and `tier` is NULL for an unclassified run';

-- 0023's culprit rates, with a landed head's tier from v_pr_review_coverage so a queue-moved branch keeps its tier.
CREATE OR REPLACE VIEW ui_culprits AS
WITH writers AS (
	SELECT DISTINCT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
)
SELECT days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT c.repository AS repository, c.landed_at AS at, nullIf(w.model, '') AS model, c.tier AS risk_tier,
		(c.repository_id, c.number) IN (SELECT repository_id, culprit FROM v_breakages WHERE at <= now64(3)) AS culprit
	FROM v_pr_review_coverage AS c
	LEFT JOIN writers AS w ON w.repository_id = c.repository_id AND w.unresolved = c.unresolved AND w.number = c.number
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and passing review tier';
