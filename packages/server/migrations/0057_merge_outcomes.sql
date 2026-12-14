CREATE TABLE IF NOT EXISTS merge_picks (
	repository_id UInt64,
	repository LowCardinality(String),
	number UInt32,
	head FixedString(40),
	mode LowCardinality(String),
	at DateTime64(3, 'UTC'),
	rules_version Nullable(String)
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository_id, number, head)
COMMENT 'Explicit merge picks, latest pick time wins even when posts arrive out of order';

ALTER TABLE pull_events
	ADD COLUMN IF NOT EXISTS repository_id UInt64 DEFAULT 0,
	ADD COLUMN IF NOT EXISTS afk_unsure UInt16 DEFAULT 0,
	ADD COLUMN IF NOT EXISTS waiting UInt16 DEFAULT 0;

ALTER TABLE review_runs
	ADD COLUMN IF NOT EXISTS decisions String DEFAULT '[]',
	ADD COLUMN IF NOT EXISTS author_access Nullable(String),
	ADD COLUMN IF NOT EXISTS changed_codeowners Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_github Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_rules Nullable(Bool);

ALTER TABLE verified_review_runs
	ADD COLUMN IF NOT EXISTS decisions String DEFAULT '[]',
	ADD COLUMN IF NOT EXISTS author_access Nullable(String),
	ADD COLUMN IF NOT EXISTS changed_codeowners Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_github Nullable(Bool),
	ADD COLUMN IF NOT EXISTS changed_rules Nullable(Bool);

CREATE OR REPLACE VIEW v_review_runs AS
WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT *, if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
	if(id = 0, repository, '') AS unresolved
FROM review_runs FINAL
ORDER BY ingested_at DESC
LIMIT 1 BY id, unresolved, number, head, run
COMMENT 'Review runs, each once by its resolved repository ID (`id`, else its name as `unresolved`), PR, head and run';

CREATE OR REPLACE VIEW v_merge_outcomes AS
WITH
	(SELECT aliases FROM v_alias_lookup) AS aliases,
	events AS (
		SELECT if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= at, aliases[repository]).2) AS id,
			if(id = 0, repository, '') AS unresolved, number,
			max(afk_unsure) AS unsure, max(waiting) AS waits
		FROM pull_events FINAL WHERE afk_unsure > 0 OR waiting > 0
		GROUP BY id, unresolved, number
	),
	picks AS (
		SELECT repository_id, number, mapFromArrays(groupArray(head), groupArray(toString(mode))) AS modes
		FROM merge_picks FINAL GROUP BY repository_id, number
	),
	-- Decision holds survive a new head. Path, access and acceptance evidence belongs to a particular head.
	reviews AS (
		SELECT id, unresolved, number, max(JSONLength(decisions)) AS flagged,
			max(JSONExtractBool(ifNull(checkpoint, '{}'), 'locked')) AS locked,
			groupArray((head, author_access = 'read', changed_codeowners, changed_github, changed_rules, outcome = 'findings accepted')) AS runs
		FROM v_review_runs GROUP BY id, unresolved, number
	),
	bugs AS (
		SELECT repository_id, culprit, groupArray(at) AS times
		FROM v_breakages WHERE repository_id != 0 GROUP BY repository_id, culprit
	),
	if(l.repository_id = 0, l.repository, '') AS missing_name,
	if(l.tested_head IS NOT NULL AND arrayExists(x -> x.1 = l.tested_head, r.runs), assumeNotNull(l.tested_head), l.head_sha) AS reviewed,
	arrayFilter(x -> x.1 = reviewed, r.runs) AS matched
SELECT l.repository_id AS repository_id, l.repository AS repository, l.number AS number, l.landed_at AS landed_at,
	coalesce(nullIf(m.modes[ifNull(l.tested_head,l.head_sha)], ''), nullIf(m.modes[l.head_sha], ''), 'unknown') AS mode,
	arrayFilter(x -> notEmpty(x), [
		if(startsWith(p.head_ref, 'quest-plan/'), 'quest-plan', ''),
		if(startsWith(p.head_ref, 'quest-import/'), 'quest-import', ''),
		if(startsWith(p.head_ref, 'release-plz'), 'release-plz', ''),
		if(e.unsure > 0, 'AFK (unsure)', ''), if(e.waits > 0, 'Waiting', ''),
		if(r.flagged > 0, 'decisions', ''), if(r.locked, 'checkpoint', ''),
		if(arrayExists(x -> x.2, matched), 'non-writer', ''),
		if(arrayExists(x -> x.3, matched), 'CODEOWNERS', ''),
		if(arrayExists(x -> x.4, matched), '.github/', ''),
		if(arrayExists(x -> x.5, matched), 'agent rules', ''),
		if(arrayExists(x -> x.6, matched), '--accept', '')
	]) AS reasons,
	toBool(l.landed_at <= now64(3) - INTERVAL 7 DAY) AS mature_7d,
	toBool(arrayExists(t -> t BETWEEN l.landed_at AND l.landed_at + INTERVAL 7 DAY, b.times)) AS escaped_7d
FROM v_landed AS l
LEFT JOIN pulls AS p FINAL ON (p.repository_id, if(p.repository_id = 0, p.repository, ''), p.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN picks AS m ON (m.repository_id, m.number) = (l.repository_id, l.number)
LEFT JOIN reviews AS r ON (r.id, r.unresolved, r.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN events AS e ON (e.id, e.unresolved, e.number) = (l.repository_id, missing_name, l.number)
LEFT JOIN bugs AS b ON (b.repository_id, b.culprit) = (l.repository_id, l.number) AND l.repository_id != 0
COMMENT 'Landed PRs with observed merge picks and Ask first signals. Missing telemetry never implies manual selection or eligibility.';
