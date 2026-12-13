-- Protocol timestamps are Unix milliseconds. A replay must not refresh the first receipt.
CREATE TABLE IF NOT EXISTS host_snapshots (
	host String,
	started_at Int64,
	incarnation String,
	sample UInt64,
	captured_at Int64,
	received_at Int64,
	cadence_ms UInt32,
	kind LowCardinality(String),
	id String,
	status LowCardinality(String),
	observed_at Nullable(Int64),
	epoch String COMMENT 'Empty for sources without counters or observations',
	state Nullable(String),
	metrics Array(Tuple(name String, unit String, counter Bool, value Float64)),
	receipt_version UInt64 MATERIALIZED bitNot(toUInt64(received_at))
) ENGINE = ReplacingMergeTree(receipt_version)
ORDER BY (host, started_at, incarnation, sample, kind, id)
COMMENT 'Private host snapshot source status, including errors and unavailable sources. All timestamps in Unix ms';

-- Select the whole winning snapshot. A source removed by a later publisher must disappear too.
CREATE OR REPLACE VIEW v_host_current AS
SELECT * FROM host_snapshots FINAL
WHERE (host, started_at, incarnation, sample) IN (
	SELECT host, untuple(max(tuple(started_at, incarnation, sample))) FROM host_snapshots GROUP BY host
)
COMMENT 'Newest producer state per host. Check status and observed_at before using retained values';

-- An error can be the first delivery of an observation, or the hundredth.
CREATE OR REPLACE VIEW v_host_observations AS
SELECT * FROM host_snapshots FINAL
WHERE observed_at IS NOT NULL
QUALIFY row_number() OVER (
	PARTITION BY host, incarnation, kind, id, observed_at ORDER BY started_at, sample
) = 1
COMMENT 'One actual measurement per source and observation instant, including service and mount states';

-- Compare adjacent observations in producer order, never arrival order. Require an uninterrupted
-- epoch as an old epoch label can return after a device replacement and publisher restart.
CREATE OR REPLACE VIEW v_host_history AS
WITH points AS (
	SELECT * EXCEPT(metrics), metric.name AS name, metric.unit AS unit,
		metric.counter AS counter, metric.value AS value
	FROM v_host_observations ARRAY JOIN metrics AS metric
), intervals AS (
	SELECT *,
		lagInFrame(observed_at) OVER series AS previous_at,
		lagInFrame(epoch) OVER series AS previous_epoch,
		lagInFrame(value) OVER series AS previous_value
	FROM points
	WINDOW series AS (PARTITION BY host, kind, id, name ORDER BY started_at, incarnation, sample
		ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)
)
SELECT * EXCEPT(previous_epoch, previous_value),
	observed_at - previous_at AS elapsed_ms,
	toBool(ifNull(elapsed_ms > 3 * toInt64(cadence_ms), false)) AS gap,
	multiIf(previous_at IS NULL, 'first', epoch != previous_epoch, 'reset',
		elapsed_ms <= 0, 'nonpositive', counter AND value < previous_value, 'decrease', 'ok') AS boundary,
	if(counter AND boundary = 'ok', value - previous_value, NULL) AS delta,
	delta / (elapsed_ms / 1000) AS rate_per_second
FROM intervals
COMMENT 'Observed gauges and cumulative counters. Gap means over three recording ticks. Deltas cover the entire interval';
