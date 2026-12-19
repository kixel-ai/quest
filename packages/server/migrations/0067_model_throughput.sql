CREATE OR REPLACE VIEW v_model_throughput AS
WITH source AS (
 SELECT model,host,end,duration_ms,output_tokens,role,
  tupleElement(timing, 'active_ms') AS active_ms,
  toStartOfHour(end) AS hour,
  end >= now64(3)-INTERVAL 2 HOUR AS recent
 FROM sessions FINAL
 WHERE model IS NOT NULL
  AND end >= now64(3)-INTERVAL 7 DAY-INTERVAL 2 HOUR
  AND end <= now64(3)
), grouped AS (
 SELECT model,
  countIf(recent AND active_ms > 0) AS recent_sessions,
  countIf(NOT recent AND active_ms > 0) AS baseline_sessions,
  sumIf(output_tokens,recent AND active_ms > 0) / nullIf(sumIf(assumeNotNull(active_ms),recent AND active_ms > 0) / 1000,0) AS recent_throughput,
  sumIf(output_tokens,NOT recent AND active_ms > 0) / nullIf(sumIf(assumeNotNull(active_ms),NOT recent AND active_ms > 0) / 1000,0) AS baseline_throughput,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent) AS recent_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent) AS recent_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent) AS baseline_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent) AS baseline_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,recent AND role='reviewing') AS recent_reviewing_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,recent AND role='reviewing') AS recent_reviewing_p90,
  quantileExactInclusiveOrNullIf(0.5)(duration_ms,NOT recent AND role='reviewing') AS baseline_reviewing_p50,
  quantileExactInclusiveOrNullIf(0.9)(duration_ms,NOT recent AND role='reviewing') AS baseline_reviewing_p90,
  groupArrayIf(host,recent) AS hosts,
  max(end) AS latest_at,
  sumMapIf([hour],[toUInt64(output_tokens)],[toUInt64(ifNull(active_ms,0))],active_ms > 0) AS hourly
 FROM source GROUP BY model
), projected AS (
 SELECT *,
  if(recent_sessions < 10 OR baseline_sessions < 10,'insufficient-data',
   if(recent_throughput < 0.35*baseline_throughput,'degraded','ok')) AS status,
  arrayMap((h,t,a) -> (h,t/nullIf(a/1000,0)), hourly.1, hourly.2, hourly.3) AS hourly_values
 FROM grouped
)
SELECT model,status,
 if(status='degraded' AND notEmpty(arrayFilter(x -> x.1 >= toStartOfHour(now64(3)-INTERVAL 2 HOUR) AND x.2 < 0.35*baseline_throughput,hourly_values)),tupleElement(arrayMin(arrayFilter(x -> x.1 >= toStartOfHour(now64(3)-INTERVAL 2 HOUR) AND x.2 < 0.35*baseline_throughput,hourly_values)),1),NULL) AS degraded_since,
 recent_sessions,baseline_sessions,recent_throughput,baseline_throughput,
 recent_p50,recent_p90,baseline_p50,baseline_p90,
 recent_reviewing_p50,recent_reviewing_p90,baseline_reviewing_p50,baseline_reviewing_p90,
 arrayMap(x -> x.2, arraySlice(arraySort(x -> (-x.1,x.2), arrayMap(host -> (countEqual(hosts,host),host), arrayDistinct(hosts))),1,5)) AS top_hosts,
 latest_at,
 arraySort(x -> x.1, arrayFilter(x -> x.1 >= toStartOfHour(now64(3))-INTERVAL 7 DAY AND x.1 <= toStartOfHour(now64(3)), hourly_values)) AS hourly_trend
FROM projected
COMMENT 'Single-pass per-model throughput and duration metrics';
