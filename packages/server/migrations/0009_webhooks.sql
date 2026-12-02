-- Applied migrations never change, so this extends 0005's tables and redefines 0006's v_quests for webhook-fed state:
-- live claims from PRs and upstream quest branches overlay each snapshot, and a schedule clears without a new push.
ALTER TABLE quest_snapshots
	ADD COLUMN IF NOT EXISTS scheduled_until Nullable(Date) COMMENT 'Latest Scheduled date across the quest and its epics.' AFTER state,
	ADD COLUMN IF NOT EXISTS state_after_schedule LowCardinality(String) COMMENT 'parked, blocked, waiting, or ready once scheduled_until passes.' AFTER scheduled_until;

ALTER TABLE pulls ADD COLUMN IF NOT EXISTS head_repository String COMMENT 'The head branch''s owner/repo, lowercase; empty when unknown.' AFTER draft;

-- Serialized observations of upstream quest refs. Preserve the deleted tip for reconciliation of delayed pushes.
CREATE TABLE IF NOT EXISTS claim_branches (
	repository LowCardinality(String),
	head_ref String,
	head_sha FixedString(40),
	deleted Bool,
	version UInt64,
	delivery String,
	observed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(version)
ORDER BY (repository, head_ref)
COMMENT 'Current upstream quest branch tips and deletion tombstones';

-- Only the authenticated queue daemon can publish landing evidence. Its candidate is the tested PR head.
CREATE TABLE IF NOT EXISTS queue_landings (
	repository LowCardinality(String),
	base String,
	number UInt32,
	candidate FixedString(40),
	at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(at)
ORDER BY (repository, base, number, candidate)
COMMENT 'Trusted queue landings by base repository, PR and tested head';


-- The earliest open claim wins over an upstream branch still holding work.
CREATE OR REPLACE VIEW v_claims AS
SELECT repository, quest, argMin(url, (priority, opened_at, number)) AS claim_url
FROM (
	SELECT repository, assumeNotNull(quest) AS quest, concat('https://github.com/', repository, '/pull/', toString(number)) AS url,
		0 AS priority, opened_at, number FROM pulls FINAL WHERE state = 'open' AND quest IS NOT NULL
	UNION ALL
	SELECT repository, concat(head_ref, '.md') AS quest, head_ref AS url, 1 AS priority, observed_at AS opened_at, 0 AS number
	FROM claim_branches FINAL
	WHERE NOT deleted AND (repository, repository, head_ref, head_sha) NOT IN (
		SELECT p.repository, p.head_repository, p.head_ref, p.head_sha FROM pulls AS p FINAL
		WHERE p.state = 'merged' OR (p.state = 'closed' AND (p.repository, p.base, p.number, p.head_sha) IN (
			SELECT repository, base, number, candidate FROM queue_landings FINAL
		))
	)
)
GROUP BY repository, quest
COMMENT 'Live open PR and branch-only quest claims';

-- The quests in each repository's latest quest-tree snapshot.
CREATE OR REPLACE VIEW v_quests AS
WITH latest AS (
	SELECT repository, argMax(commit, pushed_at) AS commit, max(pushed_at) AS at
	FROM quest_trees FINAL
	GROUP BY repository
)
SELECT
	q.repository AS repository, q.path AS path, q.milestone AS milestone, q.title AS title, q.size AS size,
	q.kind AS kind, multiIf(q.state_after_schedule = 'parked', 'parked', q.scheduled_until > today(), 'scheduled',
		q.state_after_schedule = 'blocked', 'blocked', c.claim_url != '', 'claimed', q.state_after_schedule) AS state,
	q.requires AS requires, q.waits AS waits, state = 'claimed' AS claimed,
	if(claimed, nullIf(c.claim_url, ''), NULL) AS claim_url, q.commit AS commit, q.pushed_at AS pushed_at,
	concat('https://github.com/', q.repository, '/blob/', q.commit, '/', q.path) AS url
FROM quest_snapshots AS q FINAL
INNER JOIN latest AS l ON q.repository = l.repository AND q.commit = l.commit AND q.pushed_at = l.at
LEFT JOIN v_claims AS c ON c.repository = q.repository AND c.quest = q.path
COMMENT 'Current quests per repository (latest main snapshot)';
