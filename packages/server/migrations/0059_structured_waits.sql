-- New rows store only structured waits. Historical rows keep their text for routing.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String)),
	ADD COLUMN IF NOT EXISTS afk_unsure Bool DEFAULT false;

ALTER TABLE quest_snapshots
	ADD COLUMN IF NOT EXISTS wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String));

CREATE OR REPLACE VIEW v_pulls AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT p.repository_id AS repository_id,
	multiIf(p.repository_id = 0, p.repository, mapContains(names, p.repository_id), names[p.repository_id],
			holders[p.repository] IN (0, p.repository_id), p.repository, concat(p.repository, ' (id ', toString(p.repository_id), ')')) AS repository,
	p.number AS number, p.title AS title, p.state AS state, p.draft AS draft, p.auto_merge AS auto_merge, p.merge_queue AS merge_queue,
	p.head_repository AS head_repository, p.head_repository_id AS head_repository_id, p.head_ref AS head_ref,
	p.head_sha AS head_sha, p.base AS base, p.author AS author, p.quest AS quest, p.size AS size,
	p.afk_unsure AS afk_unsure, p.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', p.wait_items) AS maintainer_waiting,
	if(empty(p.wait_items), p.waits, arrayMap(w -> tupleElement(w, 'text'), p.wait_items)) AS waits,
	length(waits) AS waiting,
	p.body AS body, p.opened_at AS opened_at, p.merged_at AS merged_at, p.closed_at AS closed_at, p.updated_at AS updated_at
FROM pulls AS p FINAL
COMMENT 'Each PR once per repository ID, under its repository''s current name';

CREATE OR REPLACE VIEW v_open_prs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.auto_merge AS auto_merge,
	if(q.head_sha = p.head_sha AND q.base = p.base, q.merge_queue, if(isNull(q.merge_queue), NULL, false)) AS merge_queue,
	p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.wait_items AS wait_items, p.maintainer_waiting AS maintainer_waiting, p.afk_unsure AS afk_unsure,
	p.waits AS waits, p.waiting AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	if(position(p.repository, ' ') = 0, concat('https://github.com/', p.repository, '/pull/', toString(p.number)), NULL) AS url
FROM v_pulls AS p
LEFT JOIN pull_merge_queue AS q FINAL ON q.repository_id = p.repository_id AND q.number = p.number
LEFT JOIN (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax(outcome, ingested_at) AS outcome, argMax(tier, ingested_at) AS tier, argMax(level, ingested_at) AS level
	FROM review_runs FINAL
	GROUP BY id, unresolved, number, head
) AS r ON r.id = p.repository_id AND r.unresolved = if(p.repository_id = 0, p.repository, '')
	AND r.number = p.number AND r.head = p.head_sha
WHERE p.state = 'open'
	AND (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number, p.head_sha) NOT IN (
		SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate FROM queue_landings FINAL
	)
COMMENT 'Open PRs: age, quest, waits, and review status at the current head';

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
	q.requires AS requires, q.wait_items AS wait_items,
	arrayCount(w -> lower(tupleElement(w, 'party')) = 'maintainer', q.wait_items) AS maintainer_waiting,
	if(empty(q.wait_items), q.waits, arrayMap(w -> tupleElement(w, 'text'), q.wait_items)) AS waits,
	length(waits) AS waiting,
	state = 'claimed' AS claimed,
	if(claimed, c.claim_url, NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', q.commit, '/', q.path), NULL) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository_id = l.repository_id AND if(q.repository_id = 0, q.repository, '') = l.unresolved
	AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository_id = q.repository_id
	AND c.unresolved = if(q.repository_id = 0, q.repository, '') AND c.quest = q.path
COMMENT 'Current quests per repository (latest main snapshot), by repository ID under its current name';
