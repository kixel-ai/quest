CREATE OR REPLACE VIEW v_model_throughput AS
SELECT toStartOfHour(start) AS hour, model,
 countIf(isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS sessions,
 sumIf(sessions.output_tokens, isNotNull(tupleElement(sessions.timing, 'active_ms')) AND tupleElement(sessions.timing, 'active_ms') > 0) AS output_tokens,
 sumOrNullIf(tupleElement(sessions.timing, 'active_ms'), isNotNull(tupleElement(sessions.timing, 'active_ms')) AND tupleElement(sessions.timing, 'active_ms') > 0) AS active_ms,
 sumIf(sessions.output_tokens, isNotNull(tupleElement(sessions.timing, 'active_ms')) AND tupleElement(sessions.timing, 'active_ms') > 0) / nullIf(sumIf(tupleElement(sessions.timing, 'active_ms'), isNotNull(tupleElement(sessions.timing, 'active_ms')) AND tupleElement(sessions.timing, 'active_ms') > 0) / 1000, 0) AS throughput,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms, isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS p50_duration_ms,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms, isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS p90_duration_ms,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms, role = 'reviewing' AND isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS reviewing_p50_duration_ms,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms, role = 'reviewing' AND isNotNull(tupleElement(timing, 'active_ms')) AND tupleElement(timing, 'active_ms') > 0) AS reviewing_p90_duration_ms,
 max(end) AS latest_at
FROM sessions FINAL WHERE model IS NOT NULL AND start >= now64(3)-INTERVAL 7 DAY-INTERVAL 2 HOUR AND start <= now64(3) GROUP BY hour, model
COMMENT 'Hourly per-model throughput and duration metrics';

CREATE OR REPLACE VIEW v_model_throughput_health AS
WITH source AS (
 SELECT model,host,start,end,duration_ms,output_tokens,tupleElement(timing, 'active_ms') AS active_ms,role,
 start >= now64(3)-INTERVAL 2 HOUR AS recent
 FROM sessions FINAL WHERE model IS NOT NULL AND start >= now64(3)-INTERVAL 7 DAY-INTERVAL 2 HOUR AND start <= now64(3)
), grouped AS (
 SELECT model,countIf(recent AND active_ms > 0) recent_sessions,countIf(NOT recent AND active_ms > 0) baseline_sessions,
 sumIf(output_tokens,recent AND active_ms > 0)/nullIf(sumIf(active_ms,recent AND active_ms > 0)/1000,0) recent_throughput,
 sumIf(output_tokens,NOT recent AND active_ms > 0)/nullIf(sumIf(active_ms,NOT recent AND active_ms > 0)/1000,0) baseline_throughput,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent) recent_p50,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent) recent_p90,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent) baseline_p50,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent) baseline_p90,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent AND role='reviewing') recent_reviewing_p50,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent AND role='reviewing') recent_reviewing_p90,
 quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent AND role='reviewing') baseline_reviewing_p50,
 quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent AND role='reviewing') baseline_reviewing_p90,
 groupArrayIf(host,recent) hosts,max(end) latest_at,minIf(start,recent AND active_ms > 0) degraded_since FROM source GROUP BY model
), hourly_source AS (
 SELECT model,toStartOfHour(start) hour,
 sumIf(output_tokens,tupleElement(timing, 'active_ms') > 0) output_tokens,
 sumIf(tupleElement(timing, 'active_ms'),tupleElement(timing, 'active_ms') > 0) active_ms
 FROM sessions FINAL
 WHERE model IS NOT NULL AND start >= now() - INTERVAL 7 DAY AND start <= now()
 GROUP BY model,hour
), hourly AS (
 SELECT model,groupArray((toUnixTimestamp(hour),output_tokens,active_ms)) hours
 FROM hourly_source WHERE active_ms > 0 GROUP BY model
)
SELECT model,if(recent_sessions < 10 OR baseline_sessions < 10,'insufficient-data',if(recent_throughput < 0.35*baseline_throughput,'degraded','ok')) status,
 if(recent_sessions < 10 OR baseline_sessions < 10 OR recent_throughput >= 0.35*baseline_throughput,NULL,degraded_since) degraded_since,recent_sessions,baseline_sessions,recent_throughput,baseline_throughput,
 recent_p50,recent_p90,baseline_p50,baseline_p90,recent_reviewing_p50,recent_reviewing_p90,baseline_reviewing_p50,baseline_reviewing_p90,
 arraySlice(arrayDistinct(hosts),1,5) top_hosts,latest_at,ifNull(h.hours,[]) hourly FROM grouped LEFT JOIN hourly h USING (model)
COMMENT 'Exact rolling model throughput health';
