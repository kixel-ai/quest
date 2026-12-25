-- 0006's burndown, by repository ID across its names, under its current name.
CREATE OR REPLACE VIEW v_burndown AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
daily AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		toDate(pushed_at) AS day, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
	GROUP BY repository_id, unresolved, day
),
counts AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, q.milestone AS milestone, d.day AS day,
		count() AS quests, countIf(q.state = 'ready') AS ready, countIf(q.state = 'claimed') AS claimed
	FROM daily AS d
	INNER JOIN quest_snapshots AS q FINAL
		ON q.repository_id = d.repository_id AND if(q.repository_id = 0, q.repository, '') = d.unresolved
			AND q.commit = d.commit AND q.pushed_at = d.at
	WHERE q.kind = 'quest'
	GROUP BY repository_id, unresolved, milestone, day
),
-- Every day with a push from each milestone's first, so a day it has no quests reads as 0 rather than missing.
grid AS (
	SELECT d.repository_id AS repository_id, d.unresolved AS unresolved, d.seen AS seen, f.milestone AS milestone,
		d.day AS day
	FROM daily AS d
	INNER JOIN (
		SELECT repository_id, unresolved, milestone, min(day) AS since FROM counts GROUP BY repository_id, unresolved, milestone
	) AS f ON f.repository_id = d.repository_id AND f.unresolved = d.unresolved
	WHERE d.day >= f.since
),
filled AS (
	SELECT g.repository_id AS repository_id, g.unresolved AS unresolved, g.seen AS seen, g.milestone AS milestone,
		g.day AS day, c.quests AS quests, c.ready AS ready, c.claimed AS claimed
	FROM grid AS g
	LEFT JOIN counts AS c ON c.repository_id = g.repository_id AND c.unresolved = g.unresolved
		AND c.milestone = g.milestone AND c.day = g.day
)
SELECT multiIf(repository_id = 0, seen, mapContains(names, repository_id), names[repository_id],
		holders[seen] IN (0, repository_id), seen, concat(seen, ' (id ', toString(repository_id), ')')) AS repository,
	milestone, day, quests, ready, claimed,
	toInt64(quests) - lagInFrame(toInt64(quests), 1, toInt64(quests)) OVER (PARTITION BY repository_id, unresolved, milestone ORDER BY day ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS delta
FROM filled
COMMENT 'Daily quest counts per milestone of unarchived repositories (days with a main push since its first), delta vs the previous such day';

-- Expand `v_claims` (from 0052) so trusted queue landings free surviving claim branches whether the PR head stayed at
-- `candidate` or moved to the recorded landed `commit`. Keep exact SHA matching here (never the telemetry time window).
CREATE OR REPLACE VIEW v_claims AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
landed AS (
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate AS sha
	FROM queue_landings FINAL
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, ''), base, number, assumeNotNull(commit) AS sha
	FROM queue_landings FINAL
	WHERE commit IS NOT NULL
),
trunks AS (
	SELECT repository_id, unresolved, argMax(default_branch, observed) AS trunk
	FROM (
		SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, default_branch, updated_at AS observed
		FROM pulls FINAL WHERE default_branch IS NOT NULL
		UNION ALL
		SELECT repository_id, '' AS unresolved, default_branch, at AS observed
		FROM repository_names FINAL WHERE default_branch IS NOT NULL
	)
	GROUP BY repository_id, unresolved
)
-- The claim's open PR, linked unless its repository's name is marked, else its claim branch.
SELECT repository, repository_id, unresolved, quest,
	if(tupleElement(claim, 1) = 1, tupleElement(claim, 3), if(position(repository, ' ') = 0,
		concat('https://github.com/', repository, '/pull/', toString(tupleElement(claim, 2))), NULL)) AS claim_url
FROM (
SELECT multiIf(repository_id = 0, any(seen), mapContains(names, repository_id), names[repository_id],
		holders[any(seen)] IN (0, repository_id), any(seen), concat(any(seen), ' (id ', toString(repository_id), ')')) AS repository,
	repository_id, unresolved, quest, argMin((priority, number, head_ref), (priority, opened_at, number)) AS claim
FROM (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		assumeNotNull(quest) AS quest, head_ref, 0 AS priority, opened_at, number
	FROM pulls FINAL
	WHERE state = 'open' AND quest IS NOT NULL
		AND (repository_id, if(repository_id = 0, repository, ''), base, number, head_sha) NOT IN landed
	UNION ALL
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, repository AS seen,
		concat(head_ref, '.md') AS quest, head_ref, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository_id, if(repository_id = 0, repository, ''), head_ref, head_sha) NOT IN (
		SELECT p.repository_id, p.unresolved, p.head_ref, p.head_sha
		FROM (
			SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, head_ref, head_sha, base, number,
				state, default_branch
			FROM pulls FINAL
			WHERE if(head_repository_id != 0, head_repository_id = repository_id, head_repository = repository)
		) AS p
		LEFT JOIN trunks AS t ON t.repository_id = p.repository_id AND t.unresolved = p.unresolved
		WHERE p.base = coalesce(p.default_branch, t.trunk)
			AND (p.state = 'merged' OR (p.repository_id, p.unresolved, p.base, p.number, p.head_sha) IN landed)
	)
)
GROUP BY repository_id, unresolved, quest
)
COMMENT 'Live open PR and branch-only quest claims by repository ID, under the repository''s current name; unresolved holds the name of a row without an ID';

CREATE OR REPLACE VIEW ui_burndown AS
SELECT days, day, repository, milestone, quests AS open_quests
FROM v_burndown ARRAY JOIN [1, 7, 30] AS days
WHERE day BETWEEN toDate(now64(3) - toIntervalDay(days), 'UTC') AND toDate(now64(3), 'UTC')
COMMENT 'Dashboard: open quests per window, milestone, and day';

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
WHERE q.repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
COMMENT 'Current quests per unarchived repository (latest main snapshot), by repository ID under its current name';

CREATE OR REPLACE VIEW ui_quests AS
WITH p -> arrayStringConcat(arrayMap(segment -> encodeURLComponent(segment), splitByChar('/', p)), '/') AS encode_path
SELECT repository, milestone, path, kind, title, state, size, length(waits) AS waits, claimed,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', commit, '/', encode_path(path)), NULL)
		AS quest_url,
	if(startsWith(q.claim_url, 'quest/'), if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/tree/',
		encode_path(assumeNotNull(q.claim_url))), NULL), q.claim_url) AS claim_url
FROM v_quests AS q
COMMENT 'Dashboard: current quests and epics';

CREATE OR REPLACE VIEW v_milestones AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
past AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	WHERE pushed_at <= now64(3) - INTERVAL 7 DAY
		AND repository_id NOT IN (SELECT repository_id FROM v_archived_repositories)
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
COMMENT 'Current quest counts per milestone of unarchived repositories by state and size, with net 7-day burn';

CREATE OR REPLACE VIEW ui_milestones AS
SELECT repository, milestone, quests AS open_quests, ready, claimed, blocked, waiting, quests_7d_ago, burned_7d,
	100 * burned_7d / nullIf(quests_7d_ago, 0) AS progress_pct
FROM v_milestones
COMMENT 'Dashboard: current quests per milestone by state, with 7-day net progress';
