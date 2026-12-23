CREATE TABLE IF NOT EXISTS alerts (
	`repository` LowCardinality(String) COMMENT 'Lowercase owner/repo, as posted.',
	`id` String COMMENT 'The alert''s key, a colon, and its cycle: shared by every event from its first post to its resolution.',
	`action` LowCardinality(String) COMMENT 'received (every post taken), then started, deduped, or followed_up; retried, pr_opened, resolved_ops, pr_merged, escalated, or fallback_discord.',
	`at` DateTime64(3, 'UTC'),
	`source` LowCardinality(String) COMMENT 'host, ci, queue, red_suite, or landing_check.',
	`key` String COMMENT 'What repeats of one failure share, across cycles and sources.',
	`host` LowCardinality(Nullable(String)) COMMENT 'The host the alert is about.',
	`title` String,
	`thread_id` Nullable(String),
	`pr` Nullable(UInt32),
	`model` LowCardinality(Nullable(String)),
	`duration_ms` Nullable(UInt64) COMMENT 'How long the action took.',
	`reason` Nullable(String),
	`reporter` LowCardinality(String) COMMENT 'The host whose token posted it.',
	`ingested_at` DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(ingested_at) PARTITION BY toYYYYMM(at) ORDER BY (repository, id, action, at)
COMMENT 'What alert receivers did with each alert, one row an event; read v_alert_funnel and ui_alert_health';
