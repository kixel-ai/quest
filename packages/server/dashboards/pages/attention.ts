import { STREAMS } from "../../src/health";
import { queueBacklogs, repoSummary } from "./backlog";
import { ci, ciTrend, failing } from "./ci-jobs";
import { beats, today, trends } from "./shared";

const gaps = `SELECT stream s,status st,reason why,observed_at o
    FROM ui_ingestion_health
    WHERE days=1 AND stream IN (${STREAMS.map((s) => `'${s}'`).join(",")})
    ORDER BY stream`;

const cacheTrendDaily = `SELECT x, sum(h) AS h, sum(m) AS m FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS h, toUInt64(0) AS m FROM numbers(30)
 UNION ALL
 SELECT toDate(hour, 'UTC') AS x, sum(hits), sum(toUInt64(greatest(lookups, hits) - hits)) FROM task_cache_events
 WHERE authenticated AND hour >= ${today}-30 AND hour < ${today}
 GROUP BY x
) GROUP BY x ORDER BY x`;

export const attention = {
	pulse: trends(false),
	ciTrend: ciTrend(false),
	cacheTrend: cacheTrendDaily,
	ciFailing: ci(`(n>=3 AND ${failing}) OR (n>=3 AND b>=3 AND b*4>=n)`),
	queueBacklogs,
	hosts: beats,
	gaps,
	repoSummary,
};
