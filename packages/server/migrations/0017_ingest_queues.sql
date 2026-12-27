-- Publish the cursor and both bounded GUID maps atomically, including when a map becomes empty.
CREATE TABLE IF NOT EXISTS webhook_redelivery_state (
    app_id UInt64,
    since Int64,
    unresolved Map(String, Int64),
    expired Map(String, Int64) COMMENT 'Last sighting of each expired GUID in milliseconds',
    version UInt64
) ENGINE = ReplacingMergeTree(version)
ORDER BY app_id
COMMENT 'Durable webhook redelivery cursor and GUID state';

-- Version zero is a webhook delivery. A duplicate cannot undo backoff or revive a completed push.
CREATE TABLE IF NOT EXISTS pending_tree_syncs (
    repository_id UInt64,
    repository String,
    installation UInt64,
    commit FixedString(40),
    pushed_at DateTime64(3, 'UTC'),
    queued_at DateTime64(3, 'UTC'),
    attempts UInt32 DEFAULT 0,
    next_retry_at DateTime64(3, 'UTC'),
    done UInt8 DEFAULT 0
) ENGINE = ReplacingMergeTree(attempts, done)
ORDER BY (repository_id, pushed_at, commit)
COMMENT 'Default-branch pushes awaiting tree and lockfile snapshots';
