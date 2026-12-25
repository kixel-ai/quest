import { projectNames } from "./shared";

export const systemAlerts = {
	alertHealth: `SELECT days d,source s,repository r,alerts n,posts p,deduped_posts dp,dedupe_pct dd,prs_opened po,prs_merged pm,
      auto_resolved a,auto_resolved_pct ap,escalated x,escalated_pct xp,fallback_alerts f,mttr_p50_ms m,mttr_p95_ms m95
    FROM ui_alert_health
    ORDER BY days,source='' DESC,alerts DESC,source,repository
    LIMIT 50 BY days`,
	repositories: projectNames,
};
