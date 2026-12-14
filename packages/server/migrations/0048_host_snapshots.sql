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

-- An error can be the first delivery of an observation, or the hundredth. Keep the
-- first sample carrying it and its first receipt, even when inserts arrive out of order.
CREATE MATERIALIZED VIEW IF NOT EXISTS host_observations
ENGINE = ReplacingMergeTree(first_delivery)
PARTITION BY toYYYYMM(fromUnixTimestamp64Milli(observed_at, 'UTC'))
ORDER BY (host, observed_at, incarnation, kind, id)
AS SELECT * EXCEPT(observed_at), assumeNotNull(observed_at) AS observed_at,
	bitNot(bitShiftLeft(toUInt128(sample), 64) + toUInt128(received_at)) AS first_delivery
FROM host_snapshots WHERE observed_at IS NOT NULL;

CREATE OR REPLACE VIEW v_host_observations AS
SELECT * EXCEPT(first_delivery) FROM host_observations FINAL
COMMENT 'One actual measurement per source and observation instant, including service and mount states';

-- Observation time can run backwards across restarts. Find the producer span
-- touching the request per host, keeping every intervening point and the last
-- earlier point per series. Only filter by observation time after computing lag.
CREATE OR REPLACE VIEW v_host_history AS
WITH bounds AS (
	SELECT host, min(tuple(started_at, incarnation, sample)) AS lo,
		max(tuple(started_at, incarnation, sample)) AS hi
	FROM v_host_observations
	WHERE observed_at >= {from_ms:Int64} AND observed_at < {until_ms:Int64}
	GROUP BY host
), points AS (
	SELECT host, kind, id, metric.name AS name, started_at, incarnation, sample, captured_at,
		received_at, cadence_ms, status, observed_at, epoch, state,
		metric.unit AS unit, metric.counter AS counter, metric.value AS value,
		tuple(started_at, incarnation, sample) AS position
	FROM v_host_observations ARRAY JOIN metrics AS metric
), bounded AS (
	SELECT * EXCEPT(position, lo, hi)
	FROM points INNER JOIN bounds USING (host)
	WHERE position BETWEEN lo AND hi
	UNION ALL
	SELECT host, kind, id, name, untuple(argMax(
		tuple(started_at, incarnation, sample, captured_at, received_at, cadence_ms, status, observed_at,
			epoch, state, unit, counter, value),
		position))
	FROM points INNER JOIN bounds USING (host)
	WHERE position < lo
	GROUP BY host, kind, id, name
), intervals AS (
	SELECT *,
		lagInFrame(toNullable(observed_at)) OVER series AS previous_at,
		lagInFrame(epoch) OVER series AS previous_epoch,
		lagInFrame(value) OVER series AS previous_value
	FROM bounded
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
FROM intervals WHERE observed_at >= {from_ms:Int64} AND observed_at < {until_ms:Int64}
COMMENT 'Observed gauges and cumulative counters in [from_ms, until_ms). Gap means over three recording ticks. Deltas cover the entire interval';
