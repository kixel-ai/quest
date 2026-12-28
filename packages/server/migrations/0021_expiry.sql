-- Expire bulky raw rows after a year. Structured session metrics stay: only each record's JSON goes.
ALTER TABLE sessions MODIFY COLUMN raw String CODEC(ZSTD(3)) TTL end + toIntervalDay(365);

ALTER TABLE workflow_jobs MODIFY TTL coalesce(created_at, ingested_at) + toIntervalDay(365);

ALTER TABLE workflow_runs MODIFY TTL coalesce(created_at, ingested_at) + toIntervalDay(365);

ALTER TABLE pull_events MODIFY TTL at + toIntervalDay(365);

ALTER TABLE host_gate_runs MODIFY TTL start + toIntervalDay(365);

ALTER TABLE queue_snapshots MODIFY TTL at + toIntervalDay(365);

ALTER TABLE queue_events MODIFY TTL at + toIntervalDay(365);

ALTER TABLE ci_stages MODIFY TTL started_at + toIntervalDay(365);

-- A materialized view's own storage takes no TTL, so host_observations becomes a table that a view fills. As in
-- 0020, only the swap changes it, and a run that stopped anywhere starts over safely.
CREATE OR REPLACE TABLE host_observations_expiring AS host_observations ENGINE = ReplacingMergeTree(first_delivery)
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(observed_at, 'UTC')) ORDER BY (host, observed_at, incarnation, kind, id)
TTL fromUnixTimestamp64Milli(observed_at, 'UTC') + toIntervalDay(365)
COMMENT 'Each host observation as first delivered, from host_snapshots; read v_host_observations';
INSERT INTO host_observations_expiring SELECT * FROM host_observations SETTINGS max_partitions_per_insert_block = 0;
SELECT throwIf((SELECT count() FROM host_observations FINAL) != (SELECT count() FROM host_observations_expiring FINAL), 'host_observations: the copy differs');
EXCHANGE TABLES host_observations AND host_observations_expiring;
DROP TABLE IF EXISTS host_observations_expiring SETTINGS max_table_size_to_drop = 0;
CREATE MATERIALIZED VIEW IF NOT EXISTS host_observations_feed TO host_observations AS
SELECT * EXCEPT observed_at, assumeNotNull(observed_at) AS observed_at,
	bitNot(bitShiftLeft(toUInt128(sample), 64) + toUInt128(received_at)) AS first_delivery
FROM host_snapshots WHERE observed_at IS NOT NULL;
