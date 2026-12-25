export const systemSources = {
	events: `SELECT stream s,status st,reason why,observed_at o,latest_at t,events n
    FROM ui_ingestion_health
    WHERE days=7
    ORDER BY observed_at DESC`,
	counts: `SELECT 'task_cache_events' k,sum(requests) n,maxOrNull(hour) x
    FROM task_cache_events
    UNION ALL SELECT 'subscription_quota_samples',count(),maxOrNull(ingested_at)
    FROM subscription_quota_samples`,
};
