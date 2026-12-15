-- NULL distinguishes pre-seed rows from a confirmed absence.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS auto_merge Nullable(Bool),
	ADD COLUMN IF NOT EXISTS merge_queue Nullable(Bool);

-- Ordinary edits and reviews replace the PR but say nothing about queue membership.
-- Keep the latest explicit observation independently, including across compaction.
CREATE MATERIALIZED VIEW IF NOT EXISTS pull_merge_queue
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository_id, number)
AS SELECT repository_id, number, base, head_sha, merge_queue, updated_at
FROM pulls WHERE merge_queue IS NOT NULL;

CREATE OR REPLACE VIEW v_pulls AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT p.repository_id AS repository_id,
	multiIf(p.repository_id = 0, p.repository, mapContains(names, p.repository_id), names[p.repository_id],
			holders[p.repository] IN (0, p.repository_id), p.repository, concat(p.repository, ' (id ', toString(p.repository_id), ')')) AS repository,
	p.number AS number, p.title AS title, p.state AS state, p.draft AS draft, p.auto_merge AS auto_merge, p.merge_queue AS merge_queue,
	p.head_repository AS head_repository, p.head_repository_id AS head_repository_id, p.head_ref AS head_ref,
	p.head_sha AS head_sha, p.base AS base, p.author AS author, p.quest AS quest, p.size AS size, p.waits AS waits,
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
	p.waits AS waits, length(p.waits) AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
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
