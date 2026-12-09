-- GitHub's `updated_at` has whole-second precision, so a delayed open snapshot can share a merge's `updated_at` and
-- replace the merged row. Rebuild `pulls` in place, versioned by `rank`, which breaks that tie toward the merged row
-- and keeps `updated_at` exact. A closed row gets no tie-break, so a reopen within its close's second still wins; the
-- views below cover a queue landing GitHub reports as closed. Views read `pulls` by name, so none needs redefining,
-- and a rerun rebuilds the same table. The rebuild copies a snapshot, so it runs at server start before webhooks are
-- served; don't run `quest sync-tree` or a backfill during the deploy.
CREATE OR REPLACE TABLE pulls (
	repository LowCardinality(String),
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.',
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
ORDER BY (repository, number)
COMMENT 'Latest PR state from payload-only webhooks; read v_open_prs'
AS SELECT repository, number, title, state, draft, head_repository, head_ref, head_sha, base, author, quest, size, waits,
	body, opened_at, merged_at, closed_at, updated_at, ingested_at
FROM pulls;

-- Trusted queue landing evidence ends a PR's claim even while its row still reads open: GitHub reports a queue
-- landing as closed, and a delayed open snapshot sharing that close's `updated_at` can replace the closed row. The
-- evidence matches the tested head, so a reopen on a new head stays visible. Merged rows outrank such snapshots by
-- `rank`.
CREATE OR REPLACE VIEW v_claims AS
SELECT repository, quest, argMin(url, (priority, opened_at, number)) AS claim_url
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, concat('https://github.com/', repository, '/pull/', toString(number)) AS url,
		0 AS priority, opened_at, number FROM pulls FINAL
	WHERE state = 'open' AND quest IS NOT NULL
		AND (repository, base, number, head_sha) NOT IN (SELECT repository, base, number, candidate FROM queue_landings FINAL)
	UNION ALL
	SELECT repository, concat(head_ref, '.md') AS quest, head_ref AS url, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository, repository, head_ref, head_sha) NOT IN (
		SELECT p.repository, p.head_repository, p.head_ref, p.head_sha FROM pulls AS p FINAL
		WHERE p.state = 'merged' OR (p.repository, p.base, p.number, p.head_sha) IN (
			SELECT repository, base, number, candidate FROM queue_landings FINAL
		)
	)
)
GROUP BY repository, quest
COMMENT 'Live open PR and branch-only quest claims';

-- Open PRs with their age, quest, waits, and the latest review run on their current head; a landed head is not open.
CREATE OR REPLACE VIEW v_open_prs AS
SELECT
	p.repository AS repository, p.number AS number, p.title AS title, p.draft AS draft, p.author AS author,
	p.head_ref AS head_ref, p.head_sha AS head_sha, p.base AS base, p.quest AS quest, p.size AS size,
	p.waits AS waits, length(p.waits) AS waiting, p.opened_at AS opened_at, p.updated_at AS updated_at,
	dateDiff('second', p.opened_at, now64(3)) / 86400 AS age_days,
	nullIf(r.outcome, '') AS review_outcome, nullIf(r.tier, '') AS review_tier, r.level AS review_level,
	concat('https://github.com/', p.repository, '/pull/', toString(p.number)) AS url
FROM pulls AS p FINAL
LEFT JOIN (
	SELECT repository, number, head, argMax(outcome, ingested_at) AS outcome, argMax(tier, ingested_at) AS tier,
		argMax(level, ingested_at) AS level
	FROM review_runs FINAL
	GROUP BY repository, number, head
) AS r ON r.repository = p.repository AND r.number = p.number AND r.head = p.head_sha
WHERE p.state = 'open'
	AND (p.repository, p.base, p.number, p.head_sha) NOT IN (SELECT repository, base, number, candidate FROM queue_landings FINAL)
COMMENT 'Open PRs: age, quest, waits, and review status at the current head';
