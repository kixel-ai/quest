import { queueBacklogs, releases } from "./backlog";
import { ci, ciTrend, failing } from "./ci-jobs";
import { projectNames, today } from "./shared";

export const systemCi = {
	ciTrend: ciTrend(false),
	queueTrend: `SELECT day x, round(max(p95_wait_ms)) w, round(max(p95_build_ms)) b
    FROM ui_queue_timings
    WHERE days=30 AND day>=${today}-14 AND day<${today}
    GROUP BY x ORDER BY x`,
	queueBacklogs,
	ci: ci(`(n>=3 AND ${failing}) OR b>0`),
	benchmark: `SELECT repository r, benchmark t, measure m,unit u,value v,round(change_pct,1) b,at x
    FROM ui_benchmarks
    WHERE days=7 AND change_pct IS NOT NULL
    ORDER BY abs(change_pct) DESC LIMIT 12`,
	releases,
	repositories: projectNames,
};
