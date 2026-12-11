-- `## Parked` is gone: drop the parked state from v_quests, the parked column from v_milestones, and its mentions in column comments.
ALTER TABLE quest_snapshots
	COMMENT COLUMN IF EXISTS state 'ready, claimed, waiting, blocked, or scheduled.',
	COMMENT COLUMN IF EXISTS state_after_schedule 'blocked, waiting, or ready once scheduled_until passes.';

CREATE OR REPLACE VIEW v_quests AS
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
	q.requires AS requires, q.waits AS waits, state = 'claimed' AS claimed,
	if(claimed, c.claim_url, NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', q.commit, '/', q.path), NULL) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository_id = l.repository_id AND if(q.repository_id = 0, q.repository, '') = l.unresolved
	AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository_id = q.repository_id
	AND c.unresolved = if(q.repository_id = 0, q.repository, '') AND c.quest = q.path
COMMENT 'Current quests per repository (latest main snapshot), by repository ID under its current name';

CREATE OR REPLACE VIEW v_milestones AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
past AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE pushed_at <= now64(3) - INTERVAL 7 DAY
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
	FROM v_quests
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
COMMENT 'Current quest counts per milestone by state and size, with net 7-day burn';
