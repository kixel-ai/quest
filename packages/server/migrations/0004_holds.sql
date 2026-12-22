CREATE TABLE IF NOT EXISTS holds (
	`repository_id` UInt64,
	`number` UInt32,
	`key` String COMMENT 'The quest:active label''s timeline event ID, or the claim commit''s SHA for a starter hold.',
	`harness` LowCardinality(String),
	`session` String,
	`person` LowCardinality(String) COMMENT 'The sender''s, as is `host`.',
	`host` LowCardinality(String),
	`at` SimpleAggregateFunction(max, DateTime64(3, 'UTC')) COMMENT 'When the session last took or continued the hold.',
	`gone_at` SimpleAggregateFunction(max, Nullable(DateTime64(3, 'UTC'))) COMMENT 'When the host last found the session''s process gone; NULL means unknown, never alive. One before `at` is from before the session resumed.'
) ENGINE = AggregatingMergeTree ORDER BY (repository_id, number, key, harness, session, person, host)
COMMENT 'Sessions that held a PR, by hold; posts merge to the latest times in any order. v_hold_owners reads each hold''s current owner';
