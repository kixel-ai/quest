-- Versioned quest-tree and PR state. Each `main` push appends a full quest-tree snapshot, and each PR webhook appends
-- an event and replaces the PR's row, so history comes free and the current state is the latest version.
-- One snapshot of a repository's quest tree at a `main` commit, present even when the tree is empty, so the latest
-- snapshot is the one with the latest `pushed_at`.
CREATE TABLE IF NOT EXISTS quest_trees (
	repository LowCardinality(String),
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	quests UInt32,
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository, pushed_at, commit)
COMMENT 'One row per quest-tree snapshot; its quests are in quest_snapshots';

-- One quest or epic in a snapshot.
CREATE TABLE IF NOT EXISTS quest_snapshots (
	repository LowCardinality(String),
	commit FixedString(40),
	pushed_at DateTime64(3, 'UTC'),
	path String COMMENT 'Its file, as `quest/m0/foo.md` or an epic''s `quest/m0/foo/README.md`.',
	milestone LowCardinality(String),
	title String,
	size LowCardinality(Nullable(String)),
	kind LowCardinality(String) COMMENT 'quest or epic.',
	state LowCardinality(String) COMMENT 'ready, claimed, waiting, blocked, parked, or scheduled.',
	scheduled_until Nullable(Date),
	state_after_schedule LowCardinality(String),
	requires Array(String),
	waits Array(String),
	claimed Bool,
	claim_url Nullable(String),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(pushed_at)
ORDER BY (repository, pushed_at, commit, path)
COMMENT 'Quests at each main push; read v_quests, v_milestones, v_burndown';

-- The latest state of each PR, replaced by a newer GitHub `updated_at` (a redelivered older event never wins).
CREATE TABLE IF NOT EXISTS pulls (
	repository LowCardinality(String),
	number UInt32,
	title String,
	state LowCardinality(String) COMMENT 'open, closed, or merged.',
	draft Bool,
	head_repository String,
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
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (repository, number)
COMMENT 'Latest PR state from payload-only webhooks; read v_open_prs';

-- Each PR webhook delivery, keyed by GitHub's delivery ID so a redelivery replaces it.
CREATE TABLE IF NOT EXISTS pull_events (
	delivery String,
	repository LowCardinality(String),
	number UInt32,
	event LowCardinality(String) COMMENT 'The webhook event and action, such as `pull_request`/`closed` or `pull_request_review`/`submitted`.',
	action LowCardinality(String),
	actor LowCardinality(String),
	head_sha FixedString(40),
	review_state LowCardinality(String) DEFAULT '' COMMENT 'A review''s state (approved, changes_requested, commented); empty otherwise.',
	at DateTime64(3, 'UTC'),
	ingested_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at)
PARTITION BY toYYYYMM(at)
ORDER BY (repository, number, at, delivery)
COMMENT 'PR lifecycle and review events';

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
