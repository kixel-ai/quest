-- Store what the dashboard's heaviest views compute, so requests read rows instead of each repeating the work. Every
-- refresh replaces a table whole from deduplicated sources, so a resent row never counts twice.
CREATE TABLE IF NOT EXISTS stream_freshness (
	days UInt8,
	stream String,
	latest_at Nullable(DateTime64(3, 'UTC')),
	observed_at Nullable(DateTime64(3, 'UTC')),
	events Nullable(UInt64),
	empty_events Nullable(UInt64),
	status String,
	reason String,
	refreshed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree ORDER BY (days, stream)
COMMENT 'v_stream_freshness as last refreshed; read ui_ingestion_health';

CREATE TABLE IF NOT EXISTS spend_windows (
	days UInt8,
	day Date,
	repository String,
	role String,
	size Nullable(String),
	harness LowCardinality(String),
	model Nullable(String),
	effort Nullable(String),
	host LowCardinality(String),
	sessions_state AggregateFunction(uniqExact, String, String),
	spend Float64,
	attributed_spend Float64,
	sub_spend Nullable(Float64),
	attributed_sub_spend Nullable(Float64),
	incomplete_count UInt64,
	incomplete_reasons Map(String, UInt64),
	incomplete_parts UInt64,
	refreshed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree ORDER BY (days, day, repository)
COMMENT 'v_spend_windows as last refreshed; read ui_spend';

CREATE TABLE IF NOT EXISTS workflow_red_streaks (
	repository_id UInt64,
	repository String,
	workflow String,
	event Nullable(String) COMMENT 'push or schedule.',
	failures UInt64 COMMENT 'Consecutive failed runs. Cancelled and skipped ones neither count nor break the streak.',
	red_since Nullable(DateTime64(3, 'UTC')) COMMENT 'When the first failed run finished.',
	url Nullable(String) COMMENT 'The latest failed run.',
	latest_at Nullable(DateTime64(3, 'UTC')) COMMENT 'When the latest failed run finished.',
	ships Bool COMMENT 'Whether it is named for a release or deploy, so that one failure is enough to report.',
	refreshed_at DateTime64(3, 'UTC') DEFAULT now64(3)
) ENGINE = MergeTree ORDER BY (repository_id, workflow)
COMMENT 'v_workflow_red_streaks as last refreshed';

-- Placeholders, so each refresh below can name a view that views/ defines on every start.
CREATE VIEW IF NOT EXISTS v_stream_freshness AS SELECT * EXCEPT refreshed_at FROM stream_freshness WHERE false;
CREATE VIEW IF NOT EXISTS v_spend_windows AS SELECT * EXCEPT refreshed_at FROM spend_windows WHERE false;
CREATE VIEW IF NOT EXISTS v_workflow_red_streaks AS SELECT * EXCEPT refreshed_at FROM workflow_red_streaks WHERE false;

CREATE MATERIALIZED VIEW IF NOT EXISTS stream_freshness_refresh REFRESH EVERY 1 MINUTE TO stream_freshness AS
SELECT * FROM v_stream_freshness SETTINGS final = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS spend_windows_refresh REFRESH EVERY 5 MINUTE TO spend_windows AS
SELECT * FROM v_spend_windows SETTINGS final = 1;

CREATE MATERIALIZED VIEW IF NOT EXISTS workflow_red_streaks_refresh REFRESH EVERY 1 MINUTE TO workflow_red_streaks AS
SELECT * FROM v_workflow_red_streaks SETTINGS final = 1;
