import { repoSummary } from "./backlog";
import { ci, ciTrend, failing } from "./ci-jobs";
import { today, trends } from "./shared";

export const project = {
	trends: trends(true),
	ciTrend: ciTrend(true),
	queueTimes: `SELECT repository r,day x,round(max(p95_wait_ms)) w,round(max(p95_build_ms)) b
    FROM ui_queue_timings
    WHERE days=30 AND repository={repo:String} AND day>=${today}-14 AND day<${today}
    GROUP BY r,x ORDER BY x`,
	ci: ci(`repository={repo:String} AND ((n>=3 AND ${failing}) OR b>0)`),
	repoSummary: `SELECT * FROM (${repoSummary}) WHERE r={repo:String}`,
};
