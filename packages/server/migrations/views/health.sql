-- Counting arrivals reads every stream whole, so stream_freshness keeps the result, refreshed every minute.
CREATE OR REPLACE VIEW v_stream_freshness AS
WITH (SELECT uniqExactIf(repository_id, admitted) FROM app_repositories FINAL) AS admitted,
	toDateTime64('2000-01-01', 3, 'UTC') AS live
SELECT days, stream,
	maxIf(at, at >= live) AS latest_at, maxIf(observed, at >= live) AS observed_at,
	if(stream = 'app_repositories', admitted, countIf(recent)) AS events,
	if(stream = 'queue_snapshots', countIf(recent AND empty), NULL) AS empty_events,
	multiIf(latest_at IS NULL, 'never-seen',
		stream != 'app_repositories' AND coalesce(observed_at, latest_at) < now64(3) - toIntervalDay(days), 'quiet',
		ifNull(empty_events > 0 AND empty_events = events, false), 'fresh (empty)',
		'fresh') AS status,
	multiIf(status = 'never-seen', 'Nothing has arrived since the stream began',
		status = 'quiet', 'Nothing observed in the window, as when no work ran',
		status = 'fresh (empty)', 'Recent polls found nothing queued',
		'') AS reason
FROM (
	SELECT stream, at, observed, empty, at BETWEEN now64(3) - toIntervalDay(days) AND now64(3) AS recent, days
	FROM (
		SELECT arrayJoin(['alerts', 'sessions', 'review_runs', 'decisions', 'pulls', 'quest_trees', 'ci_runs', 'ci_stages',
			'queue_events', 'queue_snapshots', 'host_gate_runs', 'cache_savings', 'breakage_reports', 'app_repositories',
			'workflow_jobs', 'workflow_runs'])
			AS stream, CAST(NULL, 'Nullable(DateTime64(3, \'UTC\'))') AS at, at AS observed,
			CAST(NULL, 'Nullable(Bool)') AS empty
		UNION ALL SELECT 'alerts', ingested_at, at, NULL FROM alerts FINAL
		UNION ALL SELECT 'sessions', ingested_at, end, NULL FROM sessions FINAL
		UNION ALL SELECT 'review_runs', ingested_at, NULL, NULL FROM review_runs FINAL
		UNION ALL SELECT 'decisions', ingested_at, at, NULL FROM decisions FINAL
		UNION ALL SELECT 'workflow_jobs', ingested_at, coalesce(completed_at, started_at, created_at), NULL FROM workflow_jobs FINAL
		UNION ALL SELECT 'workflow_runs', ingested_at, coalesce(updated_at, created_at), NULL FROM workflow_runs FINAL
		UNION ALL SELECT 'pulls', ingested_at, updated_at, NULL FROM pulls FINAL
		UNION ALL SELECT 'quest_trees', ingested_at, pushed_at, NULL FROM quest_trees FINAL
		UNION ALL SELECT 'ci_runs', ingested_at, ended_at, NULL FROM ci_runs FINAL
		UNION ALL SELECT 'ci_stages', ingested_at, started_at, NULL FROM ci_stages FINAL
		UNION ALL SELECT 'queue_events', ingested_at, at, NULL FROM queue_events FINAL
		UNION ALL SELECT 'queue_snapshots', ingested_at, at, empty(entries) FROM queue_snapshots FINAL
		UNION ALL SELECT 'host_gate_runs', ingested_at, end, NULL FROM host_gate_runs FINAL
		UNION ALL SELECT 'cache_savings', ingested_at, ifNull(at, toDateTime64(hour, 3, 'UTC')), NULL FROM cache_savings FINAL
		UNION ALL SELECT 'breakage_reports', ingested_at, at, NULL FROM breakage_reports FINAL
		UNION ALL SELECT 'app_repositories', at, at, NULL FROM app_repositories FINAL
	) ARRAY JOIN [1, 7, 30] AS days
)
GROUP BY days, stream
COMMENT 'Each ingestion stream''s latest arrival and observation, arrivals per window, and status with its reason, computed now; read ui_ingestion_health';

CREATE OR REPLACE VIEW ui_ingestion_health AS
SELECT * EXCEPT refreshed_at FROM stream_freshness
COMMENT 'Dashboard: each ingestion stream''s latest arrival and observation, arrivals per window, and status with its reason, as of the last minute''s refresh';

CREATE OR REPLACE VIEW v_alert_funnel AS
SELECT c.*,
	-- A person's fix often posts nothing, so a later cycle of the same failure resolving also ends an escalation, as
	-- does its PR closing: the one a queue alert says was dropped, else the fix's.
	toBool(isNotNull(c.escalated_at)
		AND ifNull(max(c.resolved_at) OVER (PARTITION BY c.repository, c.key) < c.escalated_at, true)
		AND ifNull(p.closed_at < c.escalated_at, true)) AS active_escalation
FROM (
	SELECT repository, id, any(key) AS key,
		-- A red suite shares its key, and so its cycle, with that run's own CI alert.
		argMin(source, at) AS source, argMin(title, at) AS title, argMin(host, at) AS host, min(at) AS opened_at,
		countIf(action = 'received') AS received, countIf(action = 'deduped') AS deduped,
		countIf(action = 'started') AS started, countIf(action = 'followed_up') AS followed_up,
		countIf(action = 'retried') AS retried, countIf(action = 'fallback_discord') AS fallbacks,
		argMax(thread_id, at) AS thread_id, argMax(model, at) AS model, argMax(pr, at) AS pr,
		minIfOrNull(at, action = 'pr_opened') AS pr_opened_at, minIfOrNull(at, action = 'pr_merged') AS pr_merged_at,
		maxIfOrNull(at, action = 'escalated') AS escalated_at,
		argMaxIf(reason, at, action = 'escalated') AS escalation_reason,
		arrayFirstOrNull(t -> ifNull(t >= escalated_at, true),
			arraySort(groupArrayIf(at, action IN ('resolved_ops', 'pr_merged', 'filed_issue')))) AS resolved_at,
		toBool(isNotNull(resolved_at) AND isNull(escalated_at)) AS autonomous,
		dateDiff('millisecond', opened_at, resolved_at) AS resolve_ms
	FROM alerts FINAL
	GROUP BY repository, id
) AS c
LEFT JOIN (SELECT repository, number, closed_at FROM v_pulls WHERE state != 'open') AS p
	ON p.repository = c.repository
	AND p.number = if(c.source = 'queue', toUInt32OrZero(extract(c.key, ':([0-9]+)$')), ifNull(c.pr, 0))
COMMENT 'One row per alert cycle: its stages, when it was resolved after any escalation, and whether no person was needed';

CREATE OR REPLACE VIEW ui_alert_health AS
SELECT days, source, repository, count() AS alerts, sum(received) AS posts, sum(deduped) AS deduped_posts,
	100 * deduped_posts / nullIf(posts, 0) AS dedupe_pct,
	countIf(started > 0) AS started_alerts, countIf(retried > 0) AS retried_alerts, countIf(fallbacks > 0) AS fallback_alerts,
	countIf(isNotNull(pr_opened_at)) AS prs_opened, countIf(isNotNull(pr_merged_at)) AS prs_merged,
	countIf(isNotNull(resolved_at)) AS resolved, countIf(autonomous) AS auto_resolved,
	100 * auto_resolved / alerts AS auto_resolved_pct,
	countIf(isNotNull(escalated_at)) AS escalated, 100 * escalated / alerts AS escalated_pct,
	quantileExactInclusiveOrNull(0.5)(resolve_ms) AS mttr_p50_ms, quantileExactInclusiveOrNull(0.95)(resolve_ms) AS mttr_p95_ms
FROM v_alert_funnel ARRAY JOIN [1, 7, 30] AS days
WHERE opened_at >= now64(3) - toIntervalDay(days)
GROUP BY GROUPING SETS ((days, source, repository), (days))
COMMENT 'Dashboard: alerts opened in each window by source and repository; the row with neither is the window''s total';
