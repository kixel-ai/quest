-- Keep what each main push changed instead of every open quest it held: quest_snapshots grows with quests times merges.
-- Its rows stay as the source of these backfills, but nothing reads or writes it from here on.
--
-- A repository is its ID, or its name (`unresolved`) for a row from before IDs were recorded.
CREATE OR REPLACE TABLE quest_current (
	repository_id UInt64 COMMENT 'The repository''s GitHub ID.',
	unresolved LowCardinality(String) COMMENT 'The repository''s name when repository_id is 0, else empty.',
	path String COMMENT 'Its file, as `quest/m0/foo.md` or an epic''s `quest/m0/foo/README.md`.',
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	state_after_schedule LowCardinality(String) COMMENT 'blocked, waiting, or ready once scheduled_until passes.',
	scheduled_until Nullable(Date) COMMENT 'Latest Scheduled date across the quest and its epics.',
	requires Array(String),
	waits Array(String) COMMENT 'Its waits as text, from a push before wait_items was recorded.',
	wait_items Array(Tuple(party String, kind LowCardinality(String), pc Bool, text String, choices String)),
	deleted Bool DEFAULT false COMMENT 'Whether the push removed it.',
	pushed_at DateTime64(3, 'UTC') COMMENT 'The push that last changed it.'
) ENGINE = ReplacingMergeTree(pushed_at) ORDER BY (repository_id, unresolved, path)
COMMENT 'Each quest as of its repository''s latest main push, with tombstones; read v_quests';

CREATE OR REPLACE TABLE quest_changes (
	repository_id UInt64,
	unresolved LowCardinality(String) COMMENT 'As quest_current.unresolved.',
	path String,
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	deleted Bool DEFAULT false COMMENT 'Whether the push removed it. The other columns then keep what it was.',
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6) COMMENT 'Orders pushes sharing a pushed_at.'
) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository_id, unresolved, path, pushed_at, commit)
COMMENT 'Quests each main push added, removed, or gave another milestone, title, size, or kind: a path''s latest row at or before an instant is what it was then';

CREATE OR REPLACE TABLE quest_daily_counts (
	repository_id UInt64,
	unresolved LowCardinality(String) COMMENT 'As quest_current.unresolved.',
	milestone LowCardinality(String),
	day Date,
	quests UInt64 COMMENT 'Quests, epics aside, as of the day''s last push. 0 when an earlier push that day had some.',
	ready UInt64,
	claimed UInt64,
	pushed_at DateTime64(3, 'UTC') COMMENT 'The push counted.'
) ENGINE = ReplacingMergeTree(pushed_at) PARTITION BY toYYYYMM(day) ORDER BY (repository_id, unresolved, milestone, day)
COMMENT 'Quests per milestone after each day''s last main push; read v_burndown';

INSERT INTO quest_current (repository_id, unresolved, path, milestone, title, size, kind, state_after_schedule,
	scheduled_until, requires, waits, wait_items, pushed_at)
WITH latest AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, argMax(commit, pushed_at) AS commit,
		max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository_id, unresolved
)
SELECT q.repository_id, l.unresolved, q.path, q.milestone, q.title, q.size, q.kind, q.state_after_schedule,
	q.scheduled_until, q.requires, q.waits, q.wait_items, q.pushed_at
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository_id = l.repository_id AND if(q.repository_id = 0, q.repository, '') = l.unresolved
	AND q.commit = l.commit AND q.pushed_at = l.at
SETTINGS max_partitions_per_insert_block = 0;

-- Trees count from 2, so a path's first tree never reads as following the 0 lagInFrame gives a path with none before.
INSERT INTO quest_changes (repository_id, unresolved, path, milestone, title, size, kind, deleted, commit, pushed_at, ingested_at)
WITH trees AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, commit, pushed_at, ingested_at,
		1 + row_number() OVER (PARTITION BY repository_id, unresolved ORDER BY pushed_at, ingested_at, commit) AS n
	FROM quest_trees FINAL
), held AS (
	SELECT t.repository_id AS repository_id, t.unresolved AS unresolved, t.n AS n, q.path AS path,
		q.milestone AS milestone, q.title AS title, q.size AS size, q.kind AS kind,
		(toString(q.milestone), q.title, ifNull(toString(q.size), ''), toString(q.kind)) AS was
	FROM quest_snapshots AS q FINAL
	INNER JOIN trees AS t ON q.repository_id = t.repository_id AND if(q.repository_id = 0, q.repository, '') = t.unresolved
		AND q.commit = t.commit AND q.pushed_at = t.pushed_at
), steps AS (
	SELECT *, lagInFrame(n) OVER path_history AS before, lagInFrame(was) OVER path_history AS was_before,
		leadInFrame(n) OVER path_history AS after
	FROM held
	WINDOW path_history AS (PARTITION BY repository_id, unresolved, path ORDER BY n
		ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
), changes AS (
	SELECT repository_id, unresolved, path, milestone, title, size, kind, false AS deleted, n FROM steps
	WHERE before != n - 1 OR was_before != was
	UNION ALL
	-- The next tree, where there is one, lacks it.
	SELECT repository_id, unresolved, path, milestone, title, size, kind, true, n + 1 FROM steps WHERE after != n + 1
)
SELECT c.repository_id, c.unresolved, c.path, c.milestone, c.title, c.size, c.kind, c.deleted, t.commit, t.pushed_at,
	t.ingested_at
FROM changes AS c
INNER JOIN trees AS t ON t.repository_id = c.repository_id AND t.unresolved = c.unresolved AND t.n = c.n
SETTINGS max_partitions_per_insert_block = 0, max_bytes_before_external_sort = 1000000000;

INSERT INTO quest_daily_counts (repository_id, unresolved, milestone, day, quests, ready, claimed, pushed_at)
WITH daily AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, toDate(pushed_at) AS day,
		argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository_id, unresolved, day
)
SELECT d.repository_id, d.unresolved, q.milestone, d.day, count(), countIf(q.state = 'ready'),
	countIf(q.state = 'claimed'), any(d.at)
FROM quest_snapshots AS q FINAL
INNER JOIN daily AS d ON q.repository_id = d.repository_id AND if(q.repository_id = 0, q.repository, '') = d.unresolved
	AND q.commit = d.commit AND q.pushed_at = d.at
WHERE q.kind = 'quest'
GROUP BY d.repository_id, d.unresolved, q.milestone, d.day
SETTINGS max_partitions_per_insert_block = 0;

ALTER TABLE quest_snapshots MODIFY COMMENT 'Every quest each main push held until December 2026. No longer written: read v_quests, quest_changes, or quest_daily_counts';

ALTER TABLE quest_trees MODIFY COMMENT 'One row per main push whose quests were stored, even with none left; what it changed is in quest_changes';
