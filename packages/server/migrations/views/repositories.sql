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

-- all other evidence stands, including what a rename the App never saw leaves behind.
CREATE OR REPLACE VIEW v_repository_aliases AS
SELECT name, o.repository_id AS repository_id,
	if(row_number() OVER w = 1 AND NOT o.acquired, ifNull(c.created, toDateTime64('1900-01-01', 3, 'UTC')), at) AS since,
	uniqExact(o.repository_id) OVER (PARTITION BY name) AS holders
FROM (
	SELECT name, repository_id, at, acquired,
		lagInFrame(toNullable(repository_id)) OVER (PARTITION BY name ORDER BY at, NOT acquired, repository_id
			ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS previous
	FROM (
		-- The next signed name, read backwards: ClickHouse extends a prefix frame row by row but rescans a suffix frame,
		-- O(N^2). Names break ties between renames at one instant, which would otherwise follow the sort's whim.
		SELECT name, repository_id, at, source, source IN ('repository.renamed', 'repository.transferred') AS acquired,
			argMinIf(name, (at, name), acquired) OVER (PARTITION BY repository_id ORDER BY at DESC, NOT acquired DESC
				ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS next_acquired
		FROM repository_names FINAL
	)
	WHERE NOT (source IN ('pull_request', 'pull_request_review') AND name = next_acquired)
) AS o
LEFT JOIN (
	SELECT repository_id, min(created_at) AS created FROM repository_names FINAL GROUP BY repository_id
) AS c ON c.repository_id = o.repository_id
WHERE previous IS NULL OR previous != o.repository_id
WINDOW w AS (PARTITION BY name ORDER BY at, NOT o.acquired, o.repository_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
COMMENT 'Which repository ID each name resolves to from `since`; holders > 1 marks a name more than one repository went by';

-- Apart from v_repository_lookup, so only views resolving names written without their ID build it: `aliases[name]`
-- lists a name's runs by `since`, so the last run starting by an instant holds the name then.
CREATE OR REPLACE VIEW v_alias_lookup AS
SELECT mapFromArrays(groupArray(name), groupArray(runs)) AS aliases FROM (
	SELECT name, arraySort(groupArray((since, repository_id))) AS runs FROM v_repository_aliases GROUP BY name
)
COMMENT 'One row: each name''s runs as (since, repository_id) in order';

-- Which ID holds each name now: its last run, as v_alias_lookup orders them, and where GitHub redirects it.
CREATE OR REPLACE VIEW v_name_holders AS
SELECT name, argMax(repository_id, (since, repository_id)) AS repository_id FROM v_repository_aliases GROUP BY name
COMMENT 'Each name evidence covers and the repository ID that holds it now';

-- Apart from v_repositories, whose name resolution would otherwise be planned again by every view that filters on this.
CREATE OR REPLACE VIEW v_archived_repositories AS
SELECT repository_id FROM app_repositories FINAL GROUP BY repository_id HAVING argMax(archived, (admitted, at))
COMMENT 'Each repository ID GitHub had archived when last listed';

-- An ID whose latest name now resolves to another, as when it was deleted or renamed unseen and the other took the name
-- (and maybe renamed again, which leaves GitHub redirecting it there), shows marked with its ID, so neither's rows ever
-- appear as the other's. A marked name holds a space, which no GitHub name can, and views give it no link.
CREATE OR REPLACE VIEW v_repositories AS
WITH (SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
SELECT n.repository_id AS repository_id, n.name AS name,
	if(holders[n.name] IN (0, n.repository_id), n.name, concat(n.name, ' (id ', toString(n.repository_id), ')')) AS shown,
	n.repository_id IN (SELECT repository_id FROM app_repositories FINAL WHERE admitted) AS admitted,
	n.repository_id IN (SELECT repository_id FROM v_archived_repositories) AS archived
FROM (
	SELECT repository_id, argMax(name, at) AS name FROM repository_names FINAL GROUP BY repository_id
) AS n
COMMENT 'Each known repository ID, its latest name, how views show it (marked with its ID once that name resolves to another repository), whether the App holds it under an internal owner, and whether GitHub had it archived when last listed';

-- Pick a complete snapshot before joining its inputs, including snapshots with no rows.
CREATE OR REPLACE VIEW ui_release_propagation AS
WITH latest AS (
	SELECT repository_id, argMax(commit_sha, (pushed_at, ingested_at)) AS tip
	FROM repo_pin_snapshots FINAL GROUP BY repository_id
), stable AS (
	SELECT repository_id, tag, commit_sha, published_at
	FROM releases FINAL WHERE NOT prerelease
	ORDER BY published_at DESC, tag DESC LIMIT 1 BY repository_id
)
SELECT p.repository_id AS repository_id, consumer.shown AS repository, p.input_name AS input_name,
	p.locked_rev AS locked_rev, p.locked_ref AS locked_ref, p.upstream_repository AS upstream_repository,
	s.tag AS tag, s.commit_sha AS release_sha, s.published_at AS published_at,
	toBool(p.locked_rev = s.commit_sha) AS current,
	if(current, 0, greatest(0, dateDiff('second', s.published_at, now()))) AS lag_seconds
FROM repo_pins AS p FINAL
INNER JOIN latest AS l ON l.repository_id = p.repository_id AND l.tip = p.commit_sha
INNER JOIN v_repositories AS consumer ON consumer.repository_id = p.repository_id
INNER JOIN v_name_holders AS upstream ON upstream.name = p.upstream_repository
INNER JOIN stable AS s ON s.repository_id = upstream.repository_id
WHERE consumer.admitted;

-- The views below look repositories up through one row instead of joins, each of which costs a hash table per thread.
CREATE OR REPLACE VIEW v_repository_lookup AS
SELECT
	(SELECT mapFromArrays(groupArray(repository_id), groupArray(shown)) FROM v_repositories) AS names,
	(SELECT groupArray(repository_id) FROM v_repositories WHERE admitted) AS admitted,
	(SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
COMMENT 'One row: each repository ID''s shown name, the admitted IDs, and each name''s holder now; views show an ID no evidence names under the name its row was written with, marked with its ID while another holds that name';
