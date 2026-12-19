-- Hourly per-model throughput and duration metrics. Active time is nullable because
-- sessions without measured turns must not dilute token throughput.
CREATE OR REPLACE VIEW v_model_throughput AS
SELECT
	toStartOfHour(start) AS hour,
	model,
	count() AS sessions,
	countIf(isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS active_sessions,
	sumIf(output_tokens, isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS output_tokens,
	sumOrNullIf(tupleElement(timing, 'active_ms'), isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS active_ms,
	quantileExactInclusiveState(0.5)(duration_ms) AS p50_duration_state,
	quantileExactInclusiveState(0.9)(duration_ms) AS p90_duration_state,
	quantileExactInclusiveIfState(0.5)(duration_ms, role = 'reviewing') AS reviewing_p50_duration_state,
	quantileExactInclusiveIfState(0.9)(duration_ms, role = 'reviewing') AS reviewing_p90_duration_state,
	uniqExact(host) AS hosts,
	max(end) AS latest_at
FROM sessions FINAL
WHERE model IS NOT NULL
GROUP BY hour, model
COMMENT 'Hourly per-model output throughput and overall/reviewing duration metrics';

GRANT SELECT ON quest.v_model_throughput TO quest_ro;
