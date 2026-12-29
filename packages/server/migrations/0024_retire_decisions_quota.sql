-- No sender posts these legacy telemetry streams after the fleet rollout. Remove their tables, views, and session fields
-- so a fresh server and an upgraded one expose the same contract.
DROP VIEW IF EXISTS v_decision_convergence;
DROP VIEW IF EXISTS ui_quota;
DROP TABLE IF EXISTS decisions;
DROP TABLE IF EXISTS quota_samples;
DROP TABLE IF EXISTS quota_requests;

-- ClickHouse converts named tuples by field name, preserving each remaining measurement.
ALTER TABLE sessions
	DROP COLUMN IF EXISTS empty_poll_turns,
	DROP COLUMN IF EXISTS empty_poll_tokens,
	DROP COLUMN IF EXISTS idle_ms,
	MODIFY COLUMN timing Tuple(
		wait_ms Nullable(UInt64),
		unknown_ms UInt64,
		cpu_ms Nullable(Float64),
		waits_by_kind_ms Map(String, UInt64)
	) DEFAULT (NULL, duration_ms, NULL, map())
SETTINGS mutations_sync = 1;
