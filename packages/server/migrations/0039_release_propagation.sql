CREATE TABLE IF NOT EXISTS releases (
	repository String,
	repository_id UInt64,
	tag String,
	target_commitish String,
	commit_sha String,
	prerelease Bool,
	published_at DateTime64(3, 'UTC'),
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, tag);

CREATE TABLE IF NOT EXISTS repo_pin_snapshots (
	repository String,
	repository_id UInt64,
	commit_sha String,
	pushed_at DateTime64(3, 'UTC'),
	pins UInt32,
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, commit_sha);

CREATE TABLE IF NOT EXISTS repo_pins (
	repository String,
	repository_id UInt64,
	commit_sha String,
	pushed_at DateTime64(3, 'UTC'),
	input_name String,
	upstream_repository String,
	locked_rev String,
	locked_ref String,
	ingested_at DateTime64(6, 'UTC') DEFAULT now64(6)
) ENGINE = ReplacingMergeTree(ingested_at)
ORDER BY (repository_id, commit_sha, input_name);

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
