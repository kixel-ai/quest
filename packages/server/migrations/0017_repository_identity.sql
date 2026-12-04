-- Repository identity: breakages, spend and landings join by GitHub repository ID, resolved from the names signed
-- evidence shows each ID went by, so a rename keeps a repository's history and a reused name never moves it. Only
-- repositories the App holds under an internal owner are admitted to breakages.

-- Each piece of signed evidence that a repository ID went by a name at an instant.
CREATE TABLE IF NOT EXISTS repository_names (
	repository_id UInt64,
	name LowCardinality(String) COMMENT 'Lowercase owner/repo.',
	at DateTime64(3, 'UTC') COMMENT 'When the evidence shows the repository held the name.',
	source LowCardinality(String) COMMENT 'The evidence: the signed webhook event that carried it, `seed` for the App''s own listing, or `import` for the legacy store.',
	created_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When the repository was created, if the evidence says; it held no name before.',
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (name, at, repository_id, source)
COMMENT 'Which repository ID went by which name when; read v_repository_aliases';

-- The latest signed addition or removal of each repository on each App installation.
CREATE TABLE IF NOT EXISTS app_repositories (
	repository_id UInt64,
	installation UInt64,
	admitted Bool COMMENT 'Installed on this installation, whose account is an internal owner.',
	at DateTime64(3, 'UTC') COMMENT 'When the server observed it.'
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, installation)
COMMENT 'The Kixel Quest App''s repositories per installation; a repository is admitted while any installation admits it';

-- What a report's names resolved to when it was written; 0 resolves the name from repository_names at `named_at`.
ALTER TABLE breakage_reports
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The culprit''s repository ID when the report''s evidence carried it; 0 resolves `repository` by name.' AFTER repository,
	ADD COLUMN IF NOT EXISTS fix_repository_id UInt64 DEFAULT 0 COMMENT 'The signed delivery''s repository ID for a merged fix''s line; 0 resolves `fix_repository` by name.' AFTER fix_repository,
	ADD COLUMN IF NOT EXISTS replaces_repository_id UInt64 DEFAULT 0 COMMENT '0 resolves `replaces_repository` by name.' AFTER replaces_repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT at COMMENT 'When the report named its repositories: a merged fix''s merge, else when it observed the breakage.' AFTER at;

-- The webhook- and queue-fed state, rebuilt keyed by repository ID, which every writer now carries, so a rename keeps a
-- repository's PRs, quest branches, trees and landings as one and a name another repository takes never merges them. A
-- row with ID 0, which no writer leaves, keys by its name. Each column is added first, so a rerun rebuilds from the
-- rebuilt table. As with 0012, a rebuild copies a snapshot, so it runs at server start before webhooks are served.
-- No store held this state before 0017 (the server had not been deployed, and the import writes IDs), so one that
-- holds any without its ID is refused rather than split between ID-keyed and name-keyed rows.
ALTER TABLE pulls
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository,
	ADD COLUMN IF NOT EXISTS head_repository_id UInt64 DEFAULT 0 AFTER head_repository;
SELECT throwIf(countIf(repository_id = 0) > 0, 'pulls holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM pulls FORMAT Null;
CREATE OR REPLACE TABLE pulls (
	repository LowCardinality(String) COMMENT 'The repository''s name when the row was written, lowercase; read v_pulls for its current one.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.',
	head_repository_id UInt64 DEFAULT 0 COMMENT 'The head branch''s repository''s GitHub ID; 0 when unknown.',
	head_ref String,
	head_sha FixedString(40),
	base LowCardinality(String),
	author LowCardinality(String),
	quest Nullable(String) COMMENT 'The quest its head branch claims, and its `## Models` size.',
	size LowCardinality(Nullable(String)),
	waits Array(String) COMMENT 'Its body''s `## Waiting` items.',
	body String CODEC(ZSTD(3)),
	opened_at DateTime64(3, 'UTC'),
	merged_at Nullable(DateTime64(3, 'UTC')),
	closed_at Nullable(DateTime64(3, 'UTC')),
	updated_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3),
	rank UInt64 MATERIALIZED toUInt64(toUnixTimestamp64Milli(updated_at)) * 2 + (state = 'merged')
		COMMENT 'The row''s version: its updated_at, then a merged row above an open or closed one from that instant.'
) ENGINE = ReplacingMergeTree(rank)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), number)
COMMENT 'Latest PR state from payload-only webhooks, by repository ID; read v_pulls'
AS SELECT repository, repository_id, number, title, state, draft, head_repository, head_repository_id, head_ref, head_sha,
	base, author, quest, size, waits, body, opened_at, merged_at, closed_at, updated_at, ingested_at
FROM pulls;

ALTER TABLE claim_branches ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;
SELECT throwIf(countIf(repository_id = 0) > 0, 'claim_branches holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM claim_branches FORMAT Null;
CREATE OR REPLACE TABLE claim_branches (
	repository LowCardinality(String) COMMENT 'The repository''s name when observed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	head_ref String,
	head_sha FixedString(40),
	deleted Bool,
	version UInt64,
	delivery String,
	observed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), head_ref)
COMMENT 'Current upstream quest branch tips and deletion tombstones, by repository ID'
AS SELECT repository, repository_id, head_ref, head_sha, deleted, version, delivery, observed_at FROM claim_branches;

ALTER TABLE quest_trees ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;
SELECT throwIf(countIf(repository_id = 0) > 0, 'quest_trees holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM quest_trees FORMAT Null;
CREATE OR REPLACE TABLE quest_trees (
	repository LowCardinality(String) COMMENT 'The repository''s name when pushed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	quests UInt32,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), pushed_at, commit)
COMMENT 'One row per quest-tree snapshot, by repository ID; its quests are in quest_snapshots'
AS SELECT repository, repository_id, commit, pushed_at, quests, ingested_at FROM quest_trees;

ALTER TABLE quest_snapshots ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;
SELECT throwIf(countIf(repository_id = 0) > 0, 'quest_snapshots holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM quest_snapshots FORMAT Null;
CREATE OR REPLACE TABLE quest_snapshots (
	repository LowCardinality(String) COMMENT 'The repository''s name when pushed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID.',
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	path String COMMENT 'Its file, as `quest/m0/foo.md` or an epic''s `quest/m0/foo/README.md`.',
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	state LowCardinality(String) COMMENT 'ready, claimed, waiting, blocked, parked, or scheduled.',
	scheduled_until Nullable(Date) COMMENT 'Latest Scheduled date across the quest and its epics.',
	state_after_schedule LowCardinality(String) COMMENT 'parked, blocked, waiting, or ready once scheduled_until passes.',
	requires Array(String),
	waits Array(String),
	claimed Bool,
	claim_url Nullable(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), pushed_at, commit, path)
COMMENT 'Quests at each main push, by repository ID; read v_quests, v_milestones, v_burndown'
AS SELECT repository, repository_id, commit, pushed_at, path, milestone, title, size, kind, state, scheduled_until,
	state_after_schedule, requires, waits, claimed, claim_url, ingested_at
FROM quest_snapshots;

ALTER TABLE queue_landings ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 AFTER repository;
SELECT throwIf(countIf(repository_id = 0) > 0, 'queue_landings holds rows from before repository IDs; rebuild them from GitHub and the import')
FROM queue_landings FORMAT Null;
CREATE OR REPLACE TABLE queue_landings (
	repository LowCardinality(String) COMMENT 'The base repository''s name when landed.',
	repository_id UInt64 DEFAULT 0 COMMENT 'The base repository''s GitHub ID.',
	base String,
	number UInt32,
	candidate FixedString(40),
	at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, if(repository_id = 0, repository, ''), base, number, candidate)
COMMENT 'Trusted queue landings by base repository ID, PR and tested head'
AS SELECT repository, repository_id, base, number, candidate, at FROM queue_landings;

ALTER TABLE queue_events
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The base repository''s GitHub ID, as the daemon resolved it.' AFTER repository;

-- How a session's or review's repository name resolves: by the ID its sender carried, else as of when it was read. A
-- row imported before this, stamped a century back (backfill.ts's HISTORY), defaults to its entry's own time.
ALTER TABLE sessions
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID as the sender resolved its name; 0 resolves `repository` as of `named_at`.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'When `repository` was read: its post, or an imported entry''s.' AFTER repository_id;
ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'The repository''s GitHub ID when the post''s evidence carried it; 0 resolves `repository` as of `named_at`.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'When `repository` was read: its post, or an imported entry''s.' AFTER repository_id;
ALTER TABLE review_rounds
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'As review_runs.repository_id.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'As review_runs.named_at.' AFTER repository_id;
ALTER TABLE finding_outcomes
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0 COMMENT 'As review_runs.repository_id, for an outcome naming its post''s repository; 0 otherwise.' AFTER repository,
	ADD COLUMN IF NOT EXISTS named_at DateTime64(3, 'UTC') DEFAULT if(ingested_at < toDateTime64('2000-01-01', 3, 'UTC'), addMilliseconds(ingested_at, 3155760000000), ingested_at) COMMENT 'As review_runs.named_at.' AFTER repository_id;

-- Each run of a name by one repository: the name resolves to `repository_id` from `since` until the next run's. Only
-- what names no ID at its source reads it: a merged fix's free-text `## Caused by` names, and rows imported or written
-- before their ID was known. A name's first run reaches back to its holder's creation, or 1900 when unknown, so a
-- reference older than all evidence resolves to the first known holder that existed by then, unless that holder took
-- the name by a rename or transfer, whose run starts there; a signed acquisition sorts first among evidence of the same
-- instant. A rename never ends a run, as GitHub redirects the old name until another repository takes it. A PR delivery
-- naming the name its repository's next signed rename or transfer took is dated before it took it, so it is dropped;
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
		SELECT name, repository_id, at, source, source IN ('repository.renamed', 'repository.transferred') AS acquired,
			argMinIf(name, at, acquired) OVER (PARTITION BY repository_id ORDER BY at, NOT acquired
				ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS next_acquired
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

-- Which ID holds each name now: its last run, as v_alias_lookup orders them, and where GitHub redirects it.
CREATE OR REPLACE VIEW v_name_holders AS
SELECT name, argMax(repository_id, (since, repository_id)) AS repository_id FROM v_repository_aliases GROUP BY name
COMMENT 'Each name evidence covers and the repository ID that holds it now';

-- An ID whose latest name now resolves to another, as when it was deleted or renamed unseen and the other took the name
-- (and maybe renamed again, which leaves GitHub redirecting it there), shows marked with its ID, so neither's rows ever
-- appear as the other's. A marked name holds a space, which no GitHub name can, and views give it no link.
CREATE OR REPLACE VIEW v_repositories AS
WITH (SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
SELECT n.repository_id AS repository_id, n.name AS name,
	if(holders[n.name] IN (0, n.repository_id), n.name, concat(n.name, ' (id ', toString(n.repository_id), ')')) AS shown,
	n.repository_id IN (SELECT repository_id FROM app_repositories FINAL WHERE admitted) AS admitted
FROM (
	SELECT repository_id, argMax(name, at) AS name FROM repository_names FINAL GROUP BY repository_id
) AS n
COMMENT 'Each known repository ID, its latest name, how views show it (marked with its ID once that name resolves to another repository), and whether the App holds it under an internal owner';

-- The views below look repositories up through one row instead of joins, each of which costs a hash table per thread.
CREATE OR REPLACE VIEW v_repository_lookup AS
SELECT
	(SELECT mapFromArrays(groupArray(repository_id), groupArray(shown)) FROM v_repositories) AS names,
	(SELECT groupArray(repository_id) FROM v_repositories WHERE admitted) AS admitted,
	(SELECT mapFromArrays(groupArray(name), groupArray(repository_id)) FROM v_name_holders) AS holders
COMMENT 'One row: each repository ID''s shown name, the admitted IDs, and each name''s holder now; views show an ID no evidence names under the name its row was written with, marked with its ID while another holds that name';

-- Apart from v_repository_lookup, so only views resolving names written without their ID build it: `aliases[name]`
-- lists a name's runs by `since`, so the last run starting by an instant holds the name then.
CREATE OR REPLACE VIEW v_alias_lookup AS
SELECT mapFromArrays(groupArray(name), groupArray(runs)) AS aliases FROM (
	SELECT name, arraySort(groupArray((since, repository_id))) AS runs FROM v_repository_aliases GROUP BY name
)
COMMENT 'One row: each name''s runs as (since, repository_id) in order';

-- Review rounds once each by resolved repository ID, PR, seat session and round: `quest review --accept` reposts a
-- round under its repository's name then, which keys apart in review_rounds once the repository is renamed.
CREATE OR REPLACE VIEW v_review_rounds AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_rounds FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, harness, session, round
COMMENT 'Review rounds, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, session and round';

-- 0006's sessions with the repository ID their sender carried, else 0, and when their repository's name was read.
CREATE OR REPLACE VIEW v_sessions AS
SELECT
	harness, session, parent, repository, repository_id, named_at, branch, quest, pulls, role, size, model, effort, arm, cohort,
	input_tokens, cache_write_tokens, cache_read_tokens, output_tokens, cost, complete,
	start, end, duration_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-queue'), waits) AS gate_queue_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'gate-run'), waits) AS gate_run_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'pull'), waits) AS pull_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'merge-queue'), waits) AS merge_queue_wait_ms,
	arraySum(w -> toUInt64(greatest(0, dateDiff('millisecond', tupleElement(w, 'start'), tupleElement(w, 'end')))) * (tupleElement(w, 'kind') = 'person'), waits) AS person_wait_ms,
	models, waits, host
FROM sessions FINAL
COMMENT 'One row per agent session, with wait totals by kind (ms)';

CREATE OR REPLACE VIEW v_priced_sessions AS
SELECT *, (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))::Bool AS cost_complete
FROM v_sessions
COMMENT 'Session telemetry with the completeness of its recorded price';

-- Each session's share of cost on each PR it worked on, by the repository ID its sender carried, else the one its name
-- resolved to when it was read.
CREATE OR REPLACE VIEW v_session_pulls AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	s.harness AS harness, s.session AS session, s.repository AS repository,
	if(s.repository_id != 0, s.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= s.named_at, aliases[s.repository]), 2)) AS repository_id,
	arrayJoin(s.pulls) AS number, s.cost / length(s.pulls) AS cost, s.cost_complete AS cost_complete, s.role AS role,
	s.size AS size, s.model AS model, s.effort AS effort, s.arm AS arm, s.cohort AS cohort, s.start AS start, s.end AS end,
	s.host AS host
FROM v_priced_sessions AS s
WHERE notEmpty(s.pulls)
COMMENT 'One row per (session, PR), cost = the session''s share on that PR; repository_id is 0 for a name no evidence resolves';

-- Each PR under its repository's current name, else the name its row was written under.
CREATE OR REPLACE VIEW v_pulls AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT p.repository_id AS repository_id,
	multiIf(p.repository_id = 0, p.repository, mapContains(names, p.repository_id), names[p.repository_id],
			holders[p.repository] IN (0, p.repository_id), p.repository, concat(p.repository, ' (id ', toString(p.repository_id), ')')) AS repository,
	p.number AS number, p.title AS title, p.state AS state, p.draft AS draft,
	p.head_repository AS head_repository, p.head_repository_id AS head_repository_id, p.head_ref AS head_ref,
	p.head_sha AS head_sha, p.base AS base, p.author AS author, p.quest AS quest, p.size AS size, p.waits AS waits,
	p.body AS body, p.opened_at AS opened_at, p.merged_at AS merged_at, p.closed_at AS closed_at, p.updated_at AS updated_at
FROM pulls AS p FINAL
COMMENT 'Each PR once per repository ID, under its repository''s current name';

-- Landed PRs, as 0011 defined them, by repository ID.
CREATE OR REPLACE VIEW v_landed AS
SELECT repository, repository_id, number, title, quest, head_sha, body, assumeNotNull(merged_at) AS landed_at
FROM v_pulls WHERE state = 'merged' AND merged_at IS NOT NULL
UNION ALL
SELECT p.repository, p.repository_id, p.number, p.title, p.quest, p.head_sha, p.body, q.at AS landed_at
FROM v_pulls AS p INNER JOIN (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, base, number, candidate, at
	FROM queue_landings FINAL
) AS q ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.base, p.number, p.head_sha)
	= (q.repository_id, q.unresolved, q.base, q.number, q.candidate)
WHERE p.state = 'closed'
COMMENT 'Landed PRs and their GitHub merge or trusted queue landing time';

-- 0012's claims by repository ID, under the repository's current name. A quest branch is held until a PR from the same
-- repository lands its tip, by GitHub's merge or a trusted queue landing.
CREATE OR REPLACE VIEW v_claims AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
landed AS (SELECT repository_id, if(repository_id = 0, repository, ''), base, number, candidate FROM queue_landings FINAL)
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
		SELECT repository_id, if(repository_id = 0, repository, ''), head_ref, head_sha FROM pulls FINAL
		WHERE if(head_repository_id != 0, head_repository_id = repository_id, head_repository = repository)
			AND (state = 'merged' OR (repository_id, if(repository_id = 0, repository, ''), base, number, head_sha) IN landed)
	)
)
GROUP BY repository_id, unresolved, quest
)
COMMENT 'Live open PR and branch-only quest claims by repository ID, under the repository''s current name; unresolved holds the name of a row without an ID';

-- 0009's quests, from each repository's latest tree by ID across its names, under its current name, so a tree pushed
-- before a rename keeps its claims and a name another repository took since never shows it.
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
	q.kind AS kind, multiIf(q.state_after_schedule = 'parked', 'parked', q.scheduled_until > today(), 'scheduled',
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

-- 0006's burndown, by repository ID across its names, under its current name.
CREATE OR REPLACE VIEW v_burndown AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
daily AS (
	SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, any(repository) AS seen,
		toDate(pushed_at) AS day, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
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
COMMENT 'Daily quest counts per milestone (days with a main push since its first), delta vs the previous such day';

-- 0006's milestones, by repository ID across its names, under its current name.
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
		countIf(state = 'blocked') AS blocked, countIf(state = 'parked') AS parked, countIf(state = 'scheduled') AS scheduled,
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
	n.claimed AS claimed, n.waiting AS waiting, n.blocked AS blocked, n.parked AS parked, n.scheduled AS scheduled,
	n.xs AS xs, n.s AS s, n.m AS m, n.l AS l, n.xl AS xl,
	if(b.milestone = '', NULL, b.quests) AS quests_7d_ago,
	if(b.milestone = '', NULL, toInt64(b.quests) - toInt64(n.quests)) AS burned_7d
FROM keys AS k
LEFT JOIN now AS n ON n.repository_id = k.repository_id AND n.unresolved = k.unresolved AND n.milestone = k.milestone
LEFT JOIN before AS b ON b.repository_id = k.repository_id AND b.unresolved = k.unresolved AND b.milestone = k.milestone
COMMENT 'Current quest counts per milestone by state and size, with net 7-day burn';

-- 0012's open PRs by repository ID, with the latest review run on their current head: a review by the ID its post
-- carried, else, as imported without one, by its name as of when it was read.
CREATE OR REPLACE VIEW v_open_prs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.waits AS waits, length(p.waits) AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	if(position(p.repository, ' ') = 0, concat('https://github.com/', p.repository, '/pull/', toString(p.number)), NULL) AS url
FROM v_pulls AS p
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

CREATE OR REPLACE VIEW v_pr_benchmark AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
session_shares AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, repository, arrayJoin(pulls) AS number, length(pulls) AS share,
		input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, timing
	FROM sessions FINAL WHERE notEmpty(pulls)
), measured AS (
	SELECT id, unresolved, number, count() AS sessions, any(repository) AS seen,
		sum(input_tokens / share) AS input_tokens, sum(cache_read_tokens / share) AS cache_read_tokens,
		sum(cache_write_tokens / share) AS cache_write_tokens, sum(output_tokens / share) AS output_tokens,
		sumOrNull(timing.active_ms / share) AS active_ms, sumOrNull(timing.wait_ms / share) AS wait_ms,
		sum(timing.unknown_ms / share) AS unknown_ms, sumOrNull(timing.cpu_ms / share) AS observed_cpu_ms,
		countIf(isNull(timing.active_ms)) AS sessions_without_turns, countIf(isNull(timing.wait_ms)) AS sessions_without_waits,
		sumMap(mapApply((kind, ms) -> (kind, ms / share), timing.waits_by_kind_ms)) AS waits_by_kind_ms
	FROM session_shares GROUP BY id, unresolved, number
), risk AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved, number, head,
		argMax((tier, risk_reason, outcome), (ingested_at, run)) AS review
	FROM review_runs FINAL GROUP BY id, unresolved, number, head
), prs AS (
	SELECT repository_id AS id, if(repository_id = 0, repository, '') AS unresolved, repository, number, title, state,
		head_sha
	FROM v_pulls
), keys AS (
	SELECT DISTINCT id, unresolved, number FROM (
		SELECT id, unresolved, number FROM measured UNION ALL SELECT id, unresolved, number FROM prs
	)
)
-- An ID no evidence names, as a session's sender may carry, shows under the name its PR row or sessions gave, marked
-- with its ID while another holds that name.
SELECT multiIf(k.id = 0, k.unresolved, mapContains(names, k.id), names[k.id], p.repository != '', p.repository,
		holders[m.seen] IN (0, k.id), m.seen, concat(m.seen, ' (id ', toString(k.id), ')')) AS repository,
	k.number AS number, nullIf(p.title, '') AS title,
	nullIf(p.state, '') AS state,
	nullIf(r.review.1, '') AS risk_tier, nullIf(r.review.2, '') AS risk_reason, nullIf(r.review.3, '') AS review_outcome,
	m.sessions AS sessions, m.input_tokens AS input_tokens, m.cache_read_tokens AS cache_read_tokens,
	m.cache_write_tokens AS cache_write_tokens, m.output_tokens AS output_tokens, m.active_ms AS active_ms,
	m.wait_ms AS wait_ms, if(m.sessions > 0, m.unknown_ms, NULL) AS unknown_ms, m.observed_cpu_ms AS observed_cpu_ms,
	m.sessions_without_turns AS sessions_without_turns, m.sessions_without_waits AS sessions_without_waits,
	m.waits_by_kind_ms AS waits_by_kind_ms,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(k.number)), NULL) AS pr_url
FROM keys AS k
LEFT JOIN prs AS p ON (k.id, k.unresolved, k.number) = (p.id, p.unresolved, p.number)
LEFT JOIN measured AS m ON (k.id, k.unresolved, k.number) = (m.id, m.unresolved, m.number)
LEFT JOIN risk AS r ON (k.id, k.unresolved, k.number, p.head_sha) = (r.id, r.unresolved, r.number, r.head)
COMMENT 'Lifetime per-PR tokens, observed CPU, measured and unknown time, and current-head review risk, once per repository ID';

-- Each breakage report with the repository IDs its names resolve to at `named_at`, unless the report carried them.
-- A report is pending until evidence resolves every repository it names, then admitted only while the App holds its
-- culprit's repository and any fix's under an internal owner. A replaced fix outside them is dropped, not the report.
CREATE OR REPLACE VIEW v_breakage_references AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases, (SELECT admitted FROM v_repository_lookup) AS admitted
SELECT repository, if(r.repository_id != 0, r.repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS repository_id,
	incident, sender, fix_repository,
	if(fix = 0, 0, if(r.fix_repository_id != 0, r.fix_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[fix_repository]), 2))) AS fix_repository_id, fix,
	culprit, culprit_merged, culprit_tier, culprit_size, culprit_writers, culprit_reviewers, found, reviewer, severity,
	replaces_repository,
	if(replaces IS NULL, 0, if(r.replaces_repository_id != 0, r.replaces_repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[ifNull(replaces_repository, '')]), 2))) AS replaces_repository_id,
	replaces, at, named_at, ingested_at,
	(r.repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[repository]))) > 1)
		OR (fix != 0 AND r.fix_repository_id = 0 AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[fix_repository]))) > 1)
		OR (replaces IS NOT NULL AND r.replaces_repository_id = 0
			AND length(arrayDistinct(arrayMap(x -> tupleElement(x, 2), aliases[ifNull(replaces_repository, '')]))) > 1) AS ambiguous,
	multiIf(repository_id = 0 OR (fix != 0 AND fix_repository_id = 0), 'pending',
		has(admitted, repository_id) AND (fix = 0 OR has(admitted, fix_repository_id)), 'admitted', 'excluded') AS state,
	replaces IS NOT NULL AND has(admitted, replaces_repository_id) AS replaces_admitted
FROM breakage_reports AS r FINAL
COMMENT 'Each breakage report with its resolved repository IDs: state is pending, admitted or excluded; ambiguous marks a name more than one repository went by';

-- 0013's fold, keyed by repository ID: each breakage once, a named incident by its culprit repository and incident,
-- else by its culprit and fix. Each field comes from the latest report naming one, a merged fix's own line before any
-- host's. Reports order by when their fix landed (its merge, else its close for a fix the merge queue landed), else
-- when they observed it, then a host's later post first, then by sender, fix, culprit and observation: only hosts'
-- revisions of an observation depend on arrival. The fix and its replacement come as a pair, the culprit's record from
-- the latest reports of the chosen culprit that hold each part, else its PR, and the breakage keeps when it was first
-- observed. A report naming no incident joins the incident whose chosen culprit and fix it names.
CREATE OR REPLACE VIEW v_breakages AS
WITH
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
	reports AS (
		SELECT r.repository_id AS repository_id, r.incident AS incident, r.fix_repository_id AS fix_repository_id,
			r.fix AS fix, r.culprit AS culprit, r.found AS found, r.reviewer AS reviewer, r.severity AS severity, r.at AS at,
			if(r.replaces_admitted, (r.replaces_repository_id, r.replaces), (toUInt64(0), CAST(NULL, 'Nullable(UInt32)')))
				AS replacement,
			(r.culprit_merged, r.culprit_tier, r.culprit_size, r.culprit_writers, r.culprit_reviewers) AS record,
			(r.sender = 0, coalesce(p.merged_at, p.closed_at, r.at),
				if(r.sender = 0, toDateTime64(0, 3, 'UTC'), r.ingested_at), r.sender, r.fix_repository_id, r.fix, r.culprit,
				r.at) AS rank
		FROM v_breakage_references AS r
		LEFT JOIN v_pulls AS p ON p.repository_id = r.fix_repository_id AND p.number = r.fix
		WHERE r.state = 'admitted'
	),
	-- Each incident's chosen culprit and fix from its own reports, and the first incident to choose each pair.
	choices AS (
		SELECT repository_id, incident, argMaxIf(culprit, rank, culprit != 0) AS choice,
			argMaxIf((fix_repository_id, fix), rank, fix != 0) AS pair
		FROM reports
		WHERE incident != ''
		GROUP BY repository_id, incident
	),
	pairs AS (
		SELECT repository_id, choice AS culprit, tupleElement(pair, 1) AS fix_repository_id, tupleElement(pair, 2) AS fix,
			min(incident) AS first_incident
		FROM choices
		WHERE choice != 0 AND tupleElement(pair, 2) != 0
		GROUP BY repository_id, culprit, fix_repository_id, fix
	),
	grouped AS (
		SELECT r.repository_id AS repository_id, if(r.incident = '', q.first_incident, r.incident) AS incident,
			r.fix_repository_id AS fix_repository_id, r.fix AS fix, r.culprit AS culprit, r.found AS found,
			r.reviewer AS reviewer, r.severity AS severity, r.at AS at, r.replacement AS replacement, r.record AS record,
			r.rank AS rank
		FROM reports AS r
		LEFT JOIN pairs AS q ON q.repository_id = r.repository_id AND q.culprit = r.culprit
			AND q.fix_repository_id = r.fix_repository_id AND q.fix = r.fix
	),
	folded AS (
		SELECT repository_id, incident,
			argMaxIf((fix_repository_id, fix, replacement), rank, fix != 0) AS owner,
			argMaxIf(culprit, rank, culprit != 0) AS chosen,
			arrayReverseSort(x -> tupleElement(x, 1), groupArrayIf((rank, culprit, record), culprit != 0)) AS records,
			argMaxIf((found, reviewer), rank, found IS NOT NULL) AS finder,
			argMaxIf(severity, rank, severity IS NOT NULL) AS latest_severity,
			min(at) AS first_at
		FROM grouped
		GROUP BY repository_id, incident, if(incident = '', fix_repository_id, 0) AS fix_repository_key,
			if(incident = '', fix, 0) AS fix_key, if(incident = '', culprit, 0) AS culprit_key
	),
	culprits AS (
		SELECT *, arrayMap(x -> tupleElement(x, 3), arrayFilter(x -> tupleElement(x, 2) = chosen, records)) AS held,
			tupleElement(owner, 1) AS owner_repository_id, tupleElement(tupleElement(owner, 3), 1) AS replaces_id
		FROM folded
	)
SELECT
	names[f.repository_id] AS repository, f.repository_id AS repository_id, f.chosen AS culprit,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 1) IS NOT NULL, f.held), 1), c.merged_at) AS culprit_merged,
	tupleElement(arrayFirst(x -> tupleElement(x, 2) IS NOT NULL, f.held), 2) AS culprit_tier,
	coalesce(tupleElement(arrayFirst(x -> tupleElement(x, 3) IS NOT NULL, f.held), 3), c.size) AS culprit_size,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 4)), f.held), 4) AS culprit_writers,
	tupleElement(arrayFirst(x -> notEmpty(tupleElement(x, 5)), f.held), 5) AS culprit_reviewers,
	names[f.owner_repository_id] AS fix_repository, f.owner_repository_id AS fix_repository_id,
	tupleElement(f.owner, 2) AS fix, f.incident AS incident,
	tupleElement(f.finder, 1) AS found, tupleElement(f.finder, 2) AS reviewer, f.latest_severity AS severity,
	if(f.replaces_id = 0, NULL, names[f.replaces_id]) AS replaces_repository, f.replaces_id AS replaces_repository_id,
	tupleElement(tupleElement(f.owner, 3), 2) AS replaces, f.first_at AS at
FROM culprits AS f
LEFT JOIN v_pulls AS c ON c.repository_id = f.repository_id AND c.number = f.chosen
COMMENT 'Escaped bugs, one row per breakage folded from admitted breakage_reports: culprit PR, fix PR (possibly another repository), and finder, each repository by its ID and latest name';

-- Each PR's agent spend by role, and the spend of the later fixes naming it as their culprit, a fix's spend split
-- equally over the distinct culprits it names (in any repository). Spend joins by repository ID across a repository's
-- names; a name no evidence resolves keeps its own key.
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
keys AS (
	SELECT DISTINCT repository_id, unresolved, number
	FROM (SELECT repository_id, unresolved, number FROM spend UNION ALL SELECT repository_id, unresolved, number FROM fixes)
)
SELECT
	-- An ID no evidence names, as a session's sender may carry, shows under the name its sessions gave, marked with its
	-- ID while another holds that name.
	multiIf(k.repository_id = 0, k.unresolved, mapContains(names, k.repository_id), names[k.repository_id],
		holders[s.seen] IN (0, k.repository_id), s.seen, concat(s.seen, ' (id ', toString(k.repository_id), ')'))
		AS repository, k.repository_id AS repository_id, k.number AS number,
	nullIf(p.title, '') AS title, nullIf(p.state, '') AS state, p.merged_at AS merged_at, p.quest AS quest, p.size AS size,
	s.sessions AS sessions, s.spent AS cost, s.writing_cost AS writing_cost, s.review_cost AS review_cost,
	s.iterate_cost AS iterate_cost, s.other_cost AS other_cost,
	f.fixes AS fixes, f.fix_cost AS fix_cost, s.spent + f.fix_cost AS total_cost,
	-- A culprit known only through a fix has no recorded spend of its own, so its spend is a lower bound.
	(s.sessions > 0 AND s.incomplete = 0)::Bool AS cost_complete, (f.incomplete_fixes = 0)::Bool AS fix_cost_complete,
	(cost_complete AND fix_cost_complete)::Bool AS total_cost_complete
FROM keys AS k
LEFT JOIN spend AS s ON s.repository_id = k.repository_id AND s.unresolved = k.unresolved AND s.number = k.number
LEFT JOIN fixes AS f ON f.repository_id = k.repository_id AND f.unresolved = k.unresolved AND f.number = k.number
LEFT JOIN v_pulls AS p ON p.repository_id = k.repository_id AND if(p.repository_id = 0, p.repository, '') = k.unresolved
	AND p.number = k.number
COMMENT 'Per-PR spend by role plus follow-up fix spend (## Caused by), total_cost = cost + fix_cost, by repository ID across its names';

CREATE OR REPLACE VIEW v_model_cells AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	-- Reviews resolve by the ID their post carried, else by the name as of when it was read.
	rounds AS (
		SELECT id, unresolved, number,
			uniqExactIf((harness, session, round), seat != 'shadow') AS rounds,
			sumIf(findings, round = 1 AND seat != 'shadow') AS first_round_findings
		FROM v_review_rounds
		GROUP BY id, unresolved, number
	),
	reviewed AS (
		SELECT DISTINCT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id, if(id = 0, repository, '') AS unresolved, number FROM review_runs FINAL
	),
	mature AS (
		SELECT repository, repository_id, number, landed_at FROM v_landed WHERE landed_at <= now64(3) - INTERVAL 7 DAY
	),
	-- Each culprit PR found within 7 days of landing, once however many breakages name it.
	escaped AS (
		SELECT DISTINCT b.repository_id AS repository_id, b.culprit AS number FROM v_breakages AS b
		INNER JOIN mature AS l ON l.repository_id = b.repository_id AND l.number = b.culprit
		WHERE b.at BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY
	),
	cells AS (
		SELECT size, role, model, effort, count() AS sessions, sum(cost) AS cost, min(cost_complete) AS cost_complete
		FROM v_priced_sessions
		WHERE model IS NOT NULL
		GROUP BY size, role, model, effort
	),
	-- Each PR a cell worked on once across its repository's names.
	worked AS (
		SELECT DISTINCT size, role, model, effort, repository_id, if(repository_id = 0, repository, '') AS unresolved, number
		FROM v_session_pulls
		WHERE model IS NOT NULL
	),
	per_pull AS (
		SELECT w.size AS size, w.role AS role, w.model AS model, w.effort AS effort, count() AS pulls,
			countIf((w.repository_id, w.unresolved, w.number) IN reviewed) AS reviewed_pulls,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.rounds, 0), (w.repository_id, w.unresolved, w.number) IN reviewed)) AS rounds_per_pull,
			if(reviewed_pulls = 0, NULL,
				avgIf(ifNull(r.first_round_findings, 0), (w.repository_id, w.unresolved, w.number) IN reviewed))
				AS first_round_findings_per_pull,
			countIf((w.repository_id, w.unresolved, w.number) IN (
				SELECT repository_id, if(repository_id = 0, repository, ''), number FROM mature
			)) AS merged_7d,
			countIf((w.repository_id, w.number) IN escaped) AS escaped_7d
		FROM worked AS w
		LEFT JOIN rounds AS r ON r.id = w.repository_id AND r.unresolved = w.unresolved AND r.number = w.number
		GROUP BY size, role, model, effort
	)
SELECT
	c.size AS size, c.role AS role, c.model AS model, c.effort AS effort, c.sessions AS sessions, c.cost AS cost,
	c.cost_complete AS cost_complete, c.cost / c.sessions AS cost_per_session, c.cost_complete AS cost_per_session_complete,
	p.pulls AS pulls, p.reviewed_pulls AS reviewed_pulls, p.rounds_per_pull AS rounds_per_pull,
	p.first_round_findings_per_pull AS first_round_findings_per_pull, p.merged_7d AS merged_7d,
	p.escaped_7d AS escaped_7d, if(p.merged_7d = 0, NULL, p.escaped_7d / p.merged_7d) AS escaped_rate_7d
FROM cells AS c
LEFT JOIN per_pull AS p
	ON p.size = c.size AND p.role = c.role AND p.model = c.model AND p.effort = c.effort
COMMENT 'Cost, review rounds and first-round findings per reviewed PR, and 7-day escaped-bug rate from trusted landing by (size, role, model, effort)';

-- Escaped bugs with their culprit's writers and reviewers (as its PR body recorded them and as sessions and review
-- rounds observed them), their finder, and their fix, which may be in another repository, each joined by repository ID.
CREATE OR REPLACE VIEW v_escaped_bugs AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	writers AS (
		SELECT repository_id, number, groupUniqArray(CAST((harness, assumeNotNull(model), assumeNotNull(effort)), 'Tuple(harness String, model String, effort String)')) AS writers
		FROM v_session_pulls
		WHERE role = 'implementing' AND model IS NOT NULL AND repository_id != 0
		GROUP BY repository_id, number
	),
	reviewers AS (
		SELECT id, number,
			groupUniqArrayIf(CAST((harness, model, effort), 'Tuple(harness String, model String, effort String)'), seat != 'shadow') AS reviewers
		FROM v_review_rounds
		GROUP BY id, number
	),
	fix_spend AS (
		SELECT repository_id, number, sum(cost) AS cost FROM v_session_pulls WHERE repository_id != 0
		GROUP BY repository_id, number
	)
SELECT
	b.repository AS culprit_repository, b.repository_id AS culprit_repository_id, nullIf(b.culprit, 0) AS culprit,
	nullIf(c.title, '') AS culprit_title, nullIf(c.author, '') AS culprit_author, b.culprit_merged AS culprit_merged,
	b.culprit_tier AS culprit_tier, b.culprit_size AS culprit_size, b.culprit_writers AS recorded_writers,
	b.culprit_reviewers AS recorded_reviewers, w.writers AS session_writers, r.reviewers AS round_reviewers,
	b.fix_repository AS fix_repository, b.fix_repository_id AS fix_repository_id, nullIf(b.fix, 0) AS fix,
	nullIf(b.incident, '') AS incident, b.found AS found, b.reviewer AS finder_reviewer, b.severity AS severity,
	b.replaces_repository AS replaces_repository, b.replaces_repository_id AS replaces_repository_id,
	b.replaces AS replaces, b.at AS found_at,
	if(b.culprit_merged IS NULL, NULL, dateDiff('second', b.culprit_merged, b.at) / 86400) AS days_to_find,
	if(b.fix = 0, NULL, s.cost) AS fix_cost,
	toBool(b.fix != 0 AND b.fix_repository_id != b.repository_id) AS cross_repository
FROM v_breakages AS b
LEFT JOIN v_pulls AS c ON c.repository_id = b.repository_id AND c.number = b.culprit
LEFT JOIN writers AS w ON w.repository_id = b.repository_id AND w.number = b.culprit
LEFT JOIN reviewers AS r ON r.id = b.repository_id AND r.number = b.culprit
LEFT JOIN fix_spend AS s ON s.repository_id = b.fix_repository_id AND s.number = b.fix
COMMENT 'Breakages joined to culprit writers/reviewers (recorded and observed), finder, and fix, by repository ID';

-- 0016's review rounds, once each by the repository ID its post carried, else its name as of when it was read, under
-- the repository's shown name, so a rename keeps a PR's rounds and a reused name never shows them.
CREATE OR REPLACE VIEW v_pr_review_rounds AS
WITH (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders
SELECT multiIf(r.id = 0, r.repository, mapContains(names, r.id), names[r.id],
		holders[r.repository] IN (0, r.id), r.repository, concat(r.repository, ' (id ', toString(r.id), ')')) AS repository, r.number AS number,
	toString(r.head) AS head, r.run AS run, r.harness AS harness, r.session AS session, r.model AS model,
	r.effort AS effort, r.seat AS seat, r.round AS round, r.score AS score, r.findings AS findings,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(r.number)), NULL) AS pr_url
FROM v_review_rounds AS r
COMMENT 'Each recorded PR review round with its seat, model, score, and finding count';

-- 0011's queue transitions by the repository ID their post carried, else their name's as of the transition, under its
-- shown name, so a rename inside a window keeps its history and a reused name never takes it. An ID no evidence names,
-- as a deleted repository's or one posting before the App is configured may be, always shows its posted name marked
-- with its ID: the /ops panels filter and group by this label, so two such IDs posting one name must never share it.
DROP VIEW IF EXISTS ui_queue;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_queue
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, day)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names
SELECT 0::Int64 AS observed_ms, days, toDate(at) AS day, id AS repository_id, repository, base, state, reason,
	count() AS events, sum(duration_ms) AS duration_sum, count(duration_ms) AS durations
FROM (
	SELECT q.id AS id,
		multiIf(q.id = 0, q.posted, mapContains(names, q.id), names[q.id], concat(q.posted, ' (id ', toString(q.id), ')'))
			AS repository,
		q.base AS base, q.state AS state, q.reason AS reason, q.at AS at, q.duration_ms AS duration_ms
	FROM (
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= at, aliases[repository]), 2)) AS id,
			repository AS posted, base, state, reason, at, duration_ms
		FROM queue_events FINAL
	) AS q
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, id, repository, base, state, reason
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: queue transitions per window, day, repository, base, state, and drop reason';

-- 0011's reviewer costs, with rounds, their outcomes and their reviewing sub-agents matched by repository ID, so an
-- outcome or sub-agent sent after a rename still counts for its round, under the repository's shown name. A round
-- reposted under a later name counts once, as does an outcome; a copy on another repository's PR keeps its own.
DROP VIEW IF EXISTS ui_reviewers;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_reviewers
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases,
	(SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
-- An outcome takes the ID of the round it settles, posted under the name it gives, before its post's: a later post may
-- carry an outcome for a round posted before a rename, or under another repository's name that its own now holds.
-- An outcome whose round no post holds takes its post's ID, else the name's holder when it was read.
posted AS (
	SELECT repository, number, harness, session, round,
		if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id
	FROM review_rounds FINAL
), outcomes AS (
	SELECT multiIf(p.id != 0, p.id, o.repository_id != 0, o.repository_id,
			tupleElement(arrayLast(x -> tupleElement(x, 1) <= o.named_at, aliases[o.repository]), 2)) AS id,
		if(id = 0, o.repository, '') AS unresolved, o.number AS number, o.harness AS harness, o.session AS session,
		o.round AS round, o.finding AS finding, argMax(o.outcome, o.ingested_at) AS outcome
	FROM finding_outcomes AS o FINAL
	LEFT JOIN posted AS p ON (p.repository, p.number, p.harness, p.session, p.round)
		= (o.repository, o.number, o.harness, o.session, o.round)
	GROUP BY id, unresolved, number, harness, session, round, finding
), by_round AS (
	SELECT id, unresolved, number, harness, session, round, count() AS settled,
		countIf(outcome = 'fixed') AS fixed, countIf(outcome = 'refuted') AS refuted
	FROM outcomes GROUP BY id, unresolved, number, harness, session, round
), rounds AS (
	SELECT *, multiIf(id = 0, repository, mapContains(names, id), names[id],
			holders[repository] IN (0, id), repository, concat(repository, ' (id ', toString(id), ')')) AS shown,
		count() OVER (PARTITION BY harness, session) AS session_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved) AS repository_rounds,
		count() OVER (PARTITION BY harness, session, id, unresolved, number) AS pull_rounds
	FROM v_review_rounds
),
-- A reviewer's cost includes its reviewing sub-agents' shares on the reviewed PR, as quest usage counts them; each
-- is recorded as its own session naming the reviewer as parent. A child naming PRs splits over the rounds on those
-- PRs, and one naming none over all of the reviewer's rounds in its repository, so each is charged once when one
-- reviewer session holds rounds on several PRs.
reviewing AS (
	SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
		if(id = 0, repository, '') AS unresolved
	FROM v_priced_sessions WHERE notEmpty(parent) AND role = 'reviewing'
), children AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, number, sum(cost / length(pulls)) AS cost,
		min(cost_complete) AS cost_complete
	FROM reviewing ARRAY JOIN pulls AS number
	GROUP BY harness, reviewer, id, unresolved, number
), unscoped AS (
	SELECT harness, assumeNotNull(parent) AS reviewer, id, unresolved, sum(cost) AS cost, min(cost_complete) AS cost_complete
	FROM reviewing WHERE empty(pulls)
	GROUP BY harness, reviewer, id, unresolved
)
SELECT 0::Int64 AS observed_ms, r.shown AS repository, s.size AS size, r.harness AS harness, r.model AS model, r.effort AS effort,
	r.seat AS seat, uniqExact((r.id, r.unresolved, r.number)) AS pr_count, sum(r.findings) AS finding_count, sum(o.fixed) AS fixed,
	sum(o.refuted) AS refuted, sum(o.settled) AS settled,
	countIf(s.session = '' OR NOT s.cost_complete OR (c.reviewer != '' AND NOT c.cost_complete)
		OR (u.reviewer != '' AND NOT u.cost_complete)) AS incomplete_rounds,
	sum(s.cost / r.session_rounds + c.cost / r.pull_rounds + u.cost / r.repository_rounds) AS cost
FROM rounds AS r LEFT JOIN by_round AS o USING (id, unresolved, number, harness, session, round)
LEFT JOIN v_priced_sessions AS s ON s.harness = r.harness AND s.session = r.session
LEFT JOIN children AS c ON c.harness = r.harness AND c.reviewer = r.session AND c.id = r.id
	AND c.unresolved = r.unresolved AND c.number = r.number
LEFT JOIN unscoped AS u ON u.harness = r.harness AND u.reviewer = r.session AND u.id = r.id
	AND u.unresolved = r.unresolved
GROUP BY repository, size, harness, model, effort, seat
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: lifetime reviewer rounds, findings, outcomes, and cost per repository and seat';

-- The dashboard aggregates that compare breakages with landings, recreated to match them by repository ID.
DROP VIEW IF EXISTS ui_merges;

-- Landed PRs per window and day, with those a breakage names as its fix and those carrying a revert marker.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_merges
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, day)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, toDate(landed_at) AS day, repository, count() AS merged, countIf(fixes) AS fix_count,
	countIf(reverts) AS revert_count
FROM (
	SELECT landed_at, repository,
		(repository_id, number) IN (SELECT fix_repository_id, fix FROM v_breakages WHERE fix != 0 AND at <= now64(3)) AS fixes,
		match(body, '(?m)^(?i:Reverts) [^[:space:]]+#[0-9]+[[:blank:]]*\\r?$|This reverts commit [0-9a-f]{40}') AS reverts
	FROM v_landed
) ARRAY JOIN [1, 7, 30] AS days
WHERE landed_at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, day, repository
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: landed, fix, and revert PRs per window, day, and repository';

DROP VIEW IF EXISTS ui_culprits;

-- PRs landed in each window by writer model and review tier, and how many a breakage names as its culprit. Writers are
-- the implementing and iterating sessions. Only a review naming the landed head can establish its tier.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_culprits
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases, writers AS (
	SELECT DISTINCT repository_id, if(repository_id = 0, repository, '') AS unresolved, number, model FROM v_session_pulls
	WHERE role IN ('implementing', 'iterating') AND notEmpty(model)
), heads AS (
	SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id, if(id = 0, repository, '') AS unresolved, number, head, argMax(tier, ingested_at) AS tier
	FROM review_runs FINAL GROUP BY id, unresolved, number, head
)
SELECT 0::Int64 AS observed_ms, days, repository, model, risk_tier, count() AS merged, countIf(culprit) AS culprit_count
FROM (
	SELECT l.repository AS repository, l.landed_at AS at, nullIf(w.model, '') AS model,
		nullIf(h.tier, '') AS risk_tier,
		(l.repository_id, l.number) IN (SELECT repository_id, culprit FROM v_breakages WHERE at <= now64(3)) AS culprit
	FROM (SELECT *, if(repository_id = 0, repository, '') AS unresolved FROM v_landed) AS l
	LEFT JOIN writers AS w ON w.repository_id = l.repository_id AND w.unresolved = l.unresolved AND w.number = l.number
	LEFT JOIN heads AS h ON h.id = l.repository_id AND h.unresolved = l.unresolved AND h.number = l.number
		AND h.head = l.head_sha
) ARRAY JOIN [1, 7, 30] AS days
WHERE at BETWEEN now64(3) - toIntervalDay(days) AND now64(3)
GROUP BY days, repository, model, risk_tier
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: landed and culprit PRs per window, repository, writer model, and risk tier';

DROP VIEW IF EXISTS ui_bugs;

-- Escaped bugs per window (0 is lifetime), as 0016 defined them, with the culprit's landing matched by repository ID.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_bugs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, days, repository, found_at)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, days, culprit_repository AS repository, found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
	culprit, fix_repository, fix,
	if(position(culprit_repository, ' ') = 0, concat('https://github.com/', culprit_repository, '/pull/', toString(culprit)), NULL)
		AS culprit_url,
	if(position(fix_repository, ' ') = 0, concat('https://github.com/', fix_repository, '/pull/', toString(fix)), NULL) AS fix_url
FROM (
	SELECT b.*, coalesce(l.landed_at, b.culprit_merged) AS culprit_landed FROM v_escaped_bugs AS b
	LEFT JOIN (SELECT repository_id, number, toNullable(landed_at) AS landed_at FROM v_landed WHERE repository_id != 0) AS l
		ON l.repository_id = b.culprit_repository_id AND l.number = b.culprit
) ARRAY JOIN [0, 1, 7, 30] AS days
WHERE found_at <= now64(3) AND (days = 0 OR found_at >= now64(3) - toIntervalDay(days))
	AND (culprit_landed IS NULL OR found_at >= culprit_landed)
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: escaped bugs per window (0 is lifetime) and culprit repository';

DROP VIEW IF EXISTS ui_quest_cost;

-- Lifetime cost per quest, as 0011 defined it, with sessions matched to PRs and their cost by repository ID.
CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quest_cost
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, (SELECT aliases FROM v_alias_lookup) AS aliases,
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
SELECT 0::Int64 AS observed_ms, repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd, spend_usd + fix_usd AS total_usd,
	min(direct_complete) AS spend_usd_complete, min(followup_complete) AS fix_usd_complete,
	(spend_usd_complete AND fix_usd_complete)::Bool AS total_usd_complete
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, cost AS direct, fix_cost AS followup,
		cost_complete AS direct_complete, fix_cost_complete AS followup_complete FROM v_pr_cost WHERE notEmpty(quest)
	-- Each unmatched PR's fix charge belongs to its one known quest. With conflicting paths only the PR total is
	-- attributable; each candidate quest keeps its known charges and a lower bound.
	UNION ALL SELECT multiIf(u.id = 0, u.unresolved, mapContains(names, u.id), names[u.id],
			holders[u.seen] IN (0, u.id), u.seen, concat(u.seen, ' (id ', toString(u.id), ')')), u.path, u.direct, if(u.paths = 1, p.fix_cost, 0),
		u.direct_complete, (p.fixes = 0 OR (p.fix_cost_complete AND (u.paths = 1 OR p.fix_cost = 0)))::Bool
	FROM unmatched AS u LEFT JOIN v_pr_cost AS p
		ON p.repository_id = u.id AND if(p.repository_id = 0, p.repository, '') = u.unresolved AND p.number = u.number
)
GROUP BY repository, quest
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per quest';

-- The dashboard views holding PR and quest links, recreated so a repository name marked with its ID, which no GitHub
-- URL can hold, has no link.
DROP VIEW IF EXISTS ui_quests;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_quests
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, milestone, path)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp, p -> arrayStringConcat(arrayMap(segment -> encodeURLComponent(segment), splitByChar('/', p)), '/') AS encode_path
SELECT 0::Int64 AS observed_ms, repository, milestone, path, kind, title, state, size, length(waits) AS waits, claimed,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/blob/', commit, '/', encode_path(path)), NULL)
		AS quest_url,
	if(startsWith(q.claim_url, 'quest/'), if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/tree/',
		encode_path(assumeNotNull(q.claim_url))), NULL), q.claim_url) AS claim_url
FROM v_quests AS q
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
SETTINGS additional_table_filters = {'quest_trees': 'pushed_at <= now64(3)'}
COMMENT 'Dashboard: current quests and epics';

DROP VIEW IF EXISTS ui_open_prs;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_open_prs
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, repository, number, title, quest, opened_at, updated_at, waiting, review_outcome, url AS pr_url
FROM v_open_prs
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: current open PRs';

DROP VIEW IF EXISTS ui_pr_cost;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_cost
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd, total_cost AS total_usd,
	cost_complete AS spend_usd_complete, fix_cost_complete AS fix_usd_complete, total_cost_complete AS total_usd_complete,
	if(position(repository, ' ') = 0, concat('https://github.com/', repository, '/pull/', toString(number)), NULL) AS pr_url
FROM v_pr_cost
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: lifetime spend and follow-up fix spend per PR';

DROP VIEW IF EXISTS ui_pr_benchmark;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_benchmark
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, * FROM v_pr_benchmark
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: lifetime per-PR tokens, timing, CPU, and risk';

DROP VIEW IF EXISTS ui_pr_review_rounds;

CREATE MATERIALIZED VIEW IF NOT EXISTS ui_pr_review_rounds
REFRESH EVERY 1 MINUTE
ENGINE = MergeTree ORDER BY (observed_ms, repository, number)
AS WITH toUnixTimestamp64Milli(now64(3)) AS stamp
SELECT 0::Int64 AS observed_ms, * FROM v_pr_review_rounds
ORDER BY observed_ms WITH FILL FROM stamp TO stamp + 1
COMMENT 'Dashboard: per-PR review rounds';
