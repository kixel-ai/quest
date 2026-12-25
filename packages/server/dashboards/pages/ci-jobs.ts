// CI job reads several tabs share.

import { identity, shown, today } from "./shared";

export const ciTrend = (project: boolean) => `WITH ${identity}, resolved AS (
 WITH arrayLast(x -> x.1<=started_at,aliases[repository]).2 AS id
 SELECT toDate(started_at, 'UTC') AS x, status, ${shown} AS project FROM ci_runs FINAL
 WHERE started_at >= ${today} - 30 AND started_at < ${today}
)
SELECT x, sum(n) AS n, sum(f) AS f FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS n, toUInt64(0) AS f FROM numbers(30)
 UNION ALL
 SELECT x, toUInt64(1), toUInt64(status='failure') FROM resolved ${project ? "WHERE project={repo:String}" : ""}
) GROUP BY x ORDER BY x`;

export const failing = "(f>0 AND f*2>=n)";
export const ci = (filter: string) => `WITH ${identity}, resolved AS (
 WITH arrayLast(x -> x.1<=started_at,aliases[repository]).2 AS id
 SELECT *,duration_ms,${shown} AS project FROM ci_runs FINAL
 WHERE started_at BETWEEN now64(3)-INTERVAL 14 DAY AND now64(3)
), jobs AS (
 SELECT project AS repository,workflow,job,status,started_at,duration_ms,cpu_ms,nix_built_paths,
   countIf(status = 'success') OVER prior AS wall_samples,
   quantileExactInclusiveOrNullIf(0.5)(duration_ms, status = 'success') OVER prior AS wall_median,
   countIf(cpu_ms IS NOT NULL AND status = 'success') OVER prior AS cpu_samples,
   quantileExactInclusiveOrNullIf(0.5)(cpu_ms, status = 'success') OVER prior AS cpu_median,
   countIf(nix_built_paths IS NOT NULL AND status = 'success') OVER prior AS nix_samples,
   quantileExactInclusiveOrNullIf(0.5)(nix_built_paths, status = 'success') OVER prior AS nix_median
 FROM resolved
 WINDOW prior AS (PARTITION BY project,workflow,job ORDER BY toUnixTimestamp64Milli(started_at)
   RANGE BETWEEN 604800000 PRECEDING AND 1 PRECEDING)
)
SELECT repository r,workflow w,job j,count() n,countIf(status='failure') f,
 countIf((wall_samples>=3 AND duration_ms>2*wall_median) OR (cpu_samples>=3 AND cpu_ms>2*cpu_median)
   OR (nix_samples>=3 AND nix_built_paths>0 AND nix_median=0)) b,
 round(quantileExactInclusiveOrNullIf(0.95)(duration_ms,status='success')) t,
 round(sumOrNull(cpu_ms)/3600000,2) h,sumOrNull(nix_built_paths) p
 FROM jobs WHERE started_at>=now64(3)-INTERVAL 7 DAY
 GROUP BY repository,workflow,job HAVING ${filter}
 ORDER BY ${failing} DESC, b DESC, f DESC, n DESC LIMIT 40`;
