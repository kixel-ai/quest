// Fixed read sets for the Grafana-style operator dashboard. Only the current
// view needs its queries, and the browser never supplies SQL. Common projections
// use r for repository, n for number or count, x for time, t for title and s for state.
import { PR_SPEND_ACTIVE_MINUTES, STREAMS } from "../src/health";
import * as routing from "./routing";

const releases = `SELECT upstream_repository, tag, repository, input_name, current, lag_seconds
    FROM ui_release_propagation
    WHERE NOT current
    ORDER BY lag_seconds DESC, upstream_repository, repository, input_name`;
const repositories = `SELECT r.shown AS r, r.archived::Bool AS archived, s.began AS seeded
    FROM v_repositories r
    LEFT JOIN (SELECT repository_id,toNullable(began) began FROM issue_seeds FINAL) s USING (repository_id)
    WHERE r.admitted
    ORDER BY r.shown`;
const untriagedIssues = `SELECT r.shown AS r, countIf(NOT has(i.labels,'quest')) AS imports
    FROM (
        SELECT repository_id, number, labels FROM ui_open_issues
        UNION ALL
        SELECT u.repository_id, u.number, u.labels
        FROM issue_updates AS u FINAL
        LEFT ANTI JOIN (SELECT DISTINCT repository_id FROM issue_seeds FINAL) AS s USING (repository_id)
        WHERE u.open
    ) AS i
    INNER JOIN v_repositories AS r USING (repository_id)
    WHERE r.admitted AND NOT r.archived
    GROUP BY r.shown`;
const polls = `SELECT if(r.shown='',q.repository,r.shown) r, base,at x,entries.number members, arrayMap(i -> isNotNull(i.testing_since),entries) testing
    FROM ui_queue_backlog q LEFT JOIN v_repositories r USING(repository_id)`;
const traffic = `SELECT if(v.shown='',q.repository,v.shown) r,base,number n,candidate,state s, at x,duration_ms ms, reason why
    FROM queue_events q LEFT JOIN v_repositories v USING(repository_id)
    WHERE at >= now64(3)-INTERVAL 14 DAY ORDER BY at DESC,ingested_at DESC LIMIT 40 BY r`;
const beats = `SELECT host h,host_status s, last_heartbeat_at x,sessions n,reviews r
    FROM ui_host_coverage
    WHERE days=1 AND host!='(unknown)'
    ORDER BY sessions DESC`;
const gaps = `SELECT stream s,status st,reason why,observed_at o
    FROM ui_ingestion_health
    WHERE days=1 AND stream IN (${STREAMS.map((s) => `'${s}'`).join(",")})
    ORDER BY stream`;
const modelThroughput = `SELECT model m,status,toBool(status='degraded') degraded,degraded_since since,recent_sessions rn,baseline_sessions bn,recent_throughput rt,baseline_throughput bt,recent_p50 rp,recent_p90 r90,recent_reviewing_p50 rrp,recent_reviewing_p90 rrp90,baseline_reviewing_p50 brrp,baseline_reviewing_p90 brrp90,baseline_p50 bp,baseline_p90 b90,latest_at fresh,top_hosts hosts,hourly_trend trend FROM v_model_throughput ORDER BY status='degraded' DESC,model`;
const modelThroughputAttention = `SELECT model m,toBool(status='degraded') degraded,degraded_since since,recent_throughput rt,baseline_throughput bt,recent_p50 rp,top_hosts hosts FROM v_model_throughput WHERE status='degraded' ORDER BY model`;

const prices = `SELECT repository r, day x,sum(spend) a, sumOrNull(sub_spend) c,
      sum(incomplete_count) i, round(sumIf(spend, sub_spend IS NULL), 2) un
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-30
    GROUP BY repository,day
    ORDER BY day DESC`;
const changes = `SELECT repository r,day x,merged m,fix_count f,revert_count v
    FROM ui_merges
    WHERE days=30 AND day>=toDate(now(), 'UTC')-30 AND day<toDate(now(), 'UTC')
    ORDER BY day DESC`;

const activity = `SELECT repository, day, merged AS merges, 0 AS escapes, 0. AS spend,NULL AS sub_spend
 FROM ui_merges WHERE days=30
 UNION ALL SELECT repository,toDate(found_at),0,1,0.,NULL FROM ui_bugs WHERE days=30
 UNION ALL SELECT repository,day,0,0,spend,sub_spend FROM ui_spend WHERE days=30`;
const today = "toDate(now(),'UTC')";
const totals =
	"sum(merges) AS merged, sum(escapes) AS escaped, round(sum(spend),2) AS spent, round(sumOrNull(sub_spend),2) AS sub_spent";
/** `totals` over the activity `when` selects, so both weeks come from one scan: planning a second dominated the read. */
const week = (prefix: string, when: string) =>
	`sumIf(merges,${when}) AS ${prefix}merged, sumIf(escapes,${when}) AS ${prefix}escaped, round(sumIf(spend,${when}),2) AS ${prefix}spent, round(sumOrNullIf(sub_spend,${when}),2) AS ${prefix}sub_spent`;
const identity = `(SELECT aliases FROM v_alias_lookup) AS aliases,
 (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders`;
const shown = `multiIf(mapContains(names,id),names[id],holders[repository]=0,repository,
 concat(repository,' (id ',toString(id),')'))`;
const sessions = `WITH ${identity},
 if(repository_id!=0, repository_id, arrayLast(x -> x.1<=named_at,aliases[repository]).2) AS id
 SELECT *, ${shown} AS shown FROM v_sessions`;
const gates = `WITH ${identity}, arrayLast(x -> x.1<=start,aliases[ifNull(repository,'')]).2 AS id
 SELECT *, if(repository IS NULL, nullIf(s.shown,''), ${shown}) AS project
 FROM host_gate_runs AS g FINAL
 LEFT JOIN (SELECT harness,session,shown FROM (${sessions})) s USING (harness,session)
 WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)`;

const trends = (project: boolean) => `SELECT x, ${totals},sum(n) AS sessions,sum(g) AS gate_queue_ms FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x,0 AS merges,0 AS escapes,0. AS spend,NULL AS sub_spend,0 AS n,0 AS g FROM numbers(30)
 UNION ALL SELECT day,merges,escapes,spend,sub_spend,0,0 FROM (${activity}) WHERE ${project ? "repository={repo:String} AND" : ""} day>=${today}-30 AND day<${today}
 UNION ALL SELECT toDate(start),0,0,0.,NULL,1,gate_queue_ms FROM ${project ? `(${sessions})` : "v_sessions"}
 WHERE ${project ? "shown={repo:String} AND" : ""} start>=${today}-30 AND start<${today}
 ) GROUP BY x ORDER BY x`;

const ciTrend = (project: boolean) => `WITH ${identity}, resolved AS (
 WITH arrayLast(x -> x.1<=started_at,aliases[repository]).2 AS id
 SELECT toDate(started_at, 'UTC') AS x, status, ${shown} AS project FROM ci_runs FINAL
 WHERE started_at >= ${today} - 30 AND started_at < ${today}
)
SELECT x, sum(n) AS n, sum(f) AS f FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS n, toUInt64(0) AS f FROM numbers(30)
 UNION ALL
 SELECT x, toUInt64(1), toUInt64(status='failure') FROM resolved ${project ? "WHERE project={repo:String}" : ""}
) GROUP BY x ORDER BY x`;

const cacheTrendDaily = `SELECT x, sum(h) AS h, sum(m) AS m FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS h, toUInt64(0) AS m FROM numbers(30)
 UNION ALL
 SELECT toDate(hour, 'UTC') AS x, sum(hits), sum(misses) FROM cache_savings
 WHERE cache='tasks' AND hour >= ${today}-30 AND hour < ${today}
 GROUP BY x
) GROUP BY x ORDER BY x`;

const activePulls = `WITH (SELECT names FROM v_repository_lookup) AS names,
 (SELECT holders FROM v_repository_lookup) AS holders,
 spend AS (
  SELECT
   lower(multiIf(
    repository_id = 0, repository,
    mapContains(names, repository_id), names[repository_id],
    holders[repository] IN (0, repository_id), repository,
    concat(repository, ' (id ', toString(repository_id), ')')
   )) AS repo,
   number,
   sum(cost) AS spend_usd,
   max(end) AS latest_end
  FROM v_session_pulls
  WHERE role != 'coordinating'
  GROUP BY repo, number
 )
SELECT
 p.repository AS r,
 p.number AS n,
 p.title AS t,
 p.size AS z,
 round(s.spend_usd, 2) AS a,
 toBool(s.latest_end >= now64(3) - INTERVAL ${PR_SPEND_ACTIVE_MINUTES} MINUTE) AS active,
 p.url AS url
FROM v_open_prs AS p
INNER JOIN spend AS s ON lower(p.repository) = s.repo AND p.number = s.number
WHERE s.spend_usd > 0
ORDER BY s.spend_usd DESC, p.repository, p.number
LIMIT 12`;

const admitted = "(SELECT shown FROM v_repositories WHERE admitted)";
const projectNames = "SELECT shown AS r FROM v_repositories WHERE admitted";
const fresh = (time: string) => `${time} BETWEEN now64(3)-toIntervalMinute({stall:UInt32}) AND now64(3)`;
const open = `SELECT p.*, ifNull(p.auto_merge,false) OR ifNull(p.merge_queue,false) OR
 if(${fresh("e.x")} AND e.x>poll.x, e.s IN ('queued','testing'), has(poll.members,p.number)) AS queued
 FROM v_open_prs p
 LEFT JOIN (SELECT r,base AS poll_base,x,members FROM (${polls}) WHERE ${fresh("x")}) poll
 ON p.repository=poll.r AND p.base=poll.poll_base
 LEFT JOIN (SELECT r,base AS event_base,n,candidate,s,x FROM (${traffic})
 LIMIT 1 BY r,event_base,n,candidate) e
 ON p.repository=e.r AND p.base=e.event_base AND p.number=e.n AND p.head_sha=e.candidate
 WHERE p.repository IN ${admitted}`;
const withDrop = `SELECT p.*, e.x AS dropped_at,e.why AS drop_reason FROM (${open}) p
 LEFT JOIN (
 SELECT * FROM (
 SELECT if(v.shown='',q.repository,v.shown) r,base,number n,candidate,toNullable(at) x,state,reason why
 FROM queue_events q LEFT JOIN v_repositories v USING(repository_id)
 ORDER BY at DESC,ingested_at DESC LIMIT 1 BY r,base,n,candidate
 ) WHERE state='dropped'
 ) e ON p.repository=e.r AND p.base=e.base AND p.number=e.n AND p.head_sha=e.candidate AND NOT p.queued`;

const repoSummary = `SELECT r,archived,seeded,coalesce(untriaged.imports,0) AS imports,
 coalesce(draft_count,0) AS draft,coalesce(ready,0) AS ready,coalesce(merging,0) AS merging,
 coalesce(p.waiting_count,0) AS waiting,coalesce(p.maintainers,0) AS maintainer_waiting,
 coalesce(metrics.merged,0) AS merged,coalesce(metrics.escaped,0) AS escaped,
 metrics.spent AS spent,metrics.sub_spent AS sub_spent,
 coalesce(metrics.prior_merged,0) AS prior_merged,coalesce(metrics.prior_escaped,0) AS prior_escaped,
 metrics.prior_spent AS prior_spent,metrics.prior_sub_spent AS prior_sub_spent
 FROM (${repositories}) inventory
 LEFT JOIN (SELECT repository r,countIf(draft) AS draft_count,countIf(NOT draft AND NOT queued) AS ready,
 countIf(NOT draft AND queued) AS merging,countIf(waiting>0) AS waiting_count,sum(maintainer_waiting) AS maintainers
 FROM (${open}) GROUP BY r) p USING(r)
 LEFT JOIN (SELECT repository r,${week("", `day>=${today}-7`)},${week("prior_", `day<${today}-7`)}
 FROM (${activity}) WHERE day>=${today}-14 AND day<${today} GROUP BY r) metrics USING(r)
 LEFT JOIN (${untriagedIssues}) untriaged USING(r)
 ORDER BY r`;

const failing = "(f>0 AND f*2>=n)";
const ci = (filter: string) => `WITH ${identity}, resolved AS (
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

const readerLimit = "LIMIT getSetting('max_result_rows')";

const queueBacklogs = `SELECT * FROM (SELECT r,base,x,length(members) AS depth,NOT (${fresh("x")}) AS stale,
 NULL AS n,NULL AS reason FROM (${polls}) WHERE r IN ${admitted} AND (depth>=10 OR stale)
 UNION ALL SELECT repository,base,dropped_at,NULL,false,number,drop_reason FROM (${withDrop}) WHERE dropped_at IS NOT NULL) ORDER BY x DESC LIMIT 100`;

const attention = {
	pulse: trends(false),
	ciTrend: ciTrend(false),
	cacheTrend: cacheTrendDaily,
	ciFailing: ci(`(n>=3 AND ${failing}) OR (n>=3 AND b>=3 AND b*4>=n)`),
	queueBacklogs,
	hosts: beats,
	gaps,
	modelThroughput: modelThroughputAttention,
	repoSummary,
};

const project = {
	trends: trends(true),
	ciTrend: ciTrend(true),
	queueTimes: `SELECT repository r,day x,round(max(p95_wait_ms)) w,round(max(p95_build_ms)) b
    FROM ui_queue_timings
    WHERE days=30 AND repository={repo:String} AND day>=${today}-14 AND day<${today}
    GROUP BY r,x ORDER BY x`,
	ci: ci(`repository={repo:String} AND ((n>=3 AND ${failing}) OR b>0)`),
	repoSummary: `SELECT * FROM (${repoSummary}) WHERE r={repo:String}`,
};

/** Fixed reads for each independently loaded view. */
export const pages = {
	attention,
	projects: {
		repoSummary,
		releases,
	},
	project,
	"models/spend": {
		pulse: trends(false),
		shifts: `SELECT model m,day x,sum(spend) a,sumOrNull(sub_spend) c
    FROM ui_spend
    WHERE days=30 AND day>=${today}-14 AND day<${today}
    GROUP BY model,day ORDER BY day DESC ${readerLimit}`,
		prices: `${prices} ${readerLimit}`,
		changes: `${changes} ${readerLimit}`,
		wastedTrend: `SELECT toString(toMonday(toDate(ended_at))) AS week,
      uniqExactIf((repository_id,number), NOT landed) AS closed_prs,
      uniqExactIf((repository_id,number), landed) AS merged_prs,
      round(sumIf(spend_usd, NOT landed), 2) AS wasted_usd,
      round(sumOrNullIf(sub_spend_usd, NOT landed), 2) AS sub_wasted_usd
    FROM v_wasted_spend
    WHERE toDate(ended_at) >= ${today}-28 AND toDate(ended_at) < ${today}
    GROUP BY week
    ORDER BY week DESC`,
		activePulls,
		costs: `SELECT p.repository r,p.number n,p.title t,round(cost,2) a,round(fix_cost,2) f,round(total_cost,2) c,total_cost_complete ok
    FROM v_pr_cost p INNER JOIN v_landed l
      ON p.repository_id=l.repository_id AND p.number=l.number
      AND if(p.repository_id=0,p.repository,'')=if(l.repository_id=0,l.repository,'')
    WHERE l.landed_at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    ORDER BY total_cost DESC,r,n LIMIT 12`,
		repositories: projectNames,
	},
	"models/quality": {
		pulse: trends(false),
		escapesByRepo: `WITH bugs AS (
      SELECT repository AS r,
        countIf(toDate(found_at) >= ${today}-7) AS e7,
        countIf(toDate(found_at) < ${today}-7) AS e_prior,
        countIf(toDate(found_at) >= ${today}-7 AND found='person') AS people,
        countIf(toDate(found_at) >= ${today}-7 AND found='check') AS checks,
        countIf(toDate(found_at) >= ${today}-7 AND found='reviewer') AS reviewers
      FROM ui_bugs
      WHERE days=30 AND toDate(found_at) >= ${today}-14 AND toDate(found_at) < ${today}
      GROUP BY r
    ), merges AS (
      SELECT repository AS r,
        sumIf(merged, day >= ${today}-7) AS m7,
        sumIf(merged, day < ${today}-7) AS m_prior
      FROM ui_merges
      WHERE days=30 AND day >= ${today}-14 AND day < ${today}
      GROUP BY r
    )
    SELECT coalesce(b.r, m.r) AS r,
      coalesce(b.e7, 0) AS e7, coalesce(m.m7, 0) AS m7,
      coalesce(b.e_prior, 0) AS e_prior, coalesce(m.m_prior, 0) AS m_prior,
      coalesce(b.people, 0) AS people, coalesce(b.checks, 0) AS checks, coalesce(b.reviewers, 0) AS reviewers
    FROM bugs b FULL OUTER JOIN merges m ON b.r = m.r
    WHERE coalesce(b.e7, 0) > 0 OR coalesce(b.e_prior, 0) > 0
    ORDER BY e7 DESC, m7 DESC`,
		escapesTrend: `SELECT x, sum(people) AS people, sum(checks) AS checks, sum(reviewers) AS reviewers, sum(other) AS other FROM (
      SELECT ${today}-toIntervalDay(number+1) AS x, toUInt64(0) AS people, toUInt64(0) AS checks, toUInt64(0) AS reviewers, toUInt64(0) AS other FROM numbers(30)
      UNION ALL
      SELECT toDate(found_at) AS x,
        toUInt64(found='person'), toUInt64(found='check'), toUInt64(found='reviewer'),
        toUInt64(found NOT IN ('person','check','reviewer'))
      FROM ui_bugs
      WHERE days=30 AND toDate(found_at) >= ${today}-30 AND toDate(found_at) < ${today}
    ) GROUP BY x ORDER BY x`,
		repositories: projectNames,
	},
	"models/health": {
		throughput: modelThroughput,
		designs: routing.designs,
		experiments: `${routing.experiments("true")} LIMIT 200`,
		models: `SELECT ifNull(model, 'Unattributed') m, ifNull(effort, '') e,
      uniqExactMerge(sessions_state) AS n,
      round(sum(spend), 2) AS a,
      round(sumOrNull(sub_spend), 2) AS c
    FROM ui_spend
    WHERE days=30 AND day>=${today}-14 AND day<${today}
    GROUP BY m, e
    HAVING n >= 10
    ORDER BY a DESC
    LIMIT 15`,
	},
	"system/ci": {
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
	},
	"system/alerts": {
		alertHealth: `SELECT days d,source s,repository r,alerts n,posts p,deduped_posts dp,dedupe_pct dd,prs_opened po,prs_merged pm,
      auto_resolved a,auto_resolved_pct ap,escalated x,escalated_pct xp,fallback_alerts f,mttr_p50_ms m,mttr_p95_ms m95
    FROM ui_alert_health
    ORDER BY days,source='' DESC,alerts DESC,source,repository
    LIMIT 50 BY days`,
		repositories: projectNames,
	},
	"system/caches": {
		cacheTrend: `SELECT hour x,cache k, sumIf(counter_value,counter='actionHits') h,sumIf(counter_value,counter='actionMisses') m,sum(hits) a,sum(misses) b
    FROM cache_savings
    WHERE hour>=${today}-14 AND ((cache='mbx' AND counter IN ('actionHits','actionMisses')) OR cache='tasks')
    GROUP BY hour,cache
    ORDER BY hour`,
		ratios: `SELECT repository r, task k, sum(hits) h, sum(lookups) n, round(sum(saved_seconds)) s
    FROM ui_task_cache
    WHERE days=7 AND authenticated
    GROUP BY ALL
    ORDER BY n DESC LIMIT 18`,
	},
	"system/fleet": {
		beats,
		work: `SELECT * FROM (SELECT host h, hour x,round(cpu_pct,1) c, round(peak_ram_pct,1) m,round(disk_free_bytes/1073741824,1) d, round(disk_free_pct,1) f,cores k,round(io_stall_pct,2) i,round(peak_load_per_core,2) l,active_agents a,active_gates g,queued_gates q
    FROM ui_host_saturation
    WHERE days=7
    ORDER BY hour DESC LIMIT 1000) ORDER BY x`,
		quota: `SELECT resource r,host h, argMax(tuple(100 * (1 - used / nullIf(limit, 0))), at).1 p,max(at) x
    FROM quota_samples FINAL
    WHERE at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    GROUP BY r,h
    ORDER BY x DESC`,
		cpu: `SELECT host h,project r,command c,count() n,round(sumOrNull(cpu_ms)/3600000,2) t,
    round(max(peak_memory_bytes)/1073741824,1) m,countIf(exit!=0 AND NOT cancelled) f
    FROM (${gates}) GROUP BY ALL ORDER BY t DESC LIMIT 12`,
		waits: `SELECT host h,project r,command c,part.1 y,count() n,round(sum(part.2)/1000,1) t FROM (
      SELECT host,project,command,if(waited_load_ms IS NULL,
        [(ifNull(wait_reason,'unknown'),dateDiff('millisecond',start,ifNull(admitted,end)))],
        arrayFilter(x -> x.2>0,[('load',toInt64(ifNull(waited_load_ms,0))),
         ('memory',toInt64(ifNull(waited_memory_ms,0))),('queue',toInt64(ifNull(waited_queue_ms,0)))])) AS parts
      FROM (${gates}) WHERE wait_reason IS NOT NULL OR ifNull(admitted,end)>start
      UNION ALL
      SELECT w.host,nullIf(s.shown,''),NULL,[(ifNull(w.wait_reason,'unknown'),dateDiff('millisecond',w.start,w.end))]
      FROM host_admit_waits w FINAL LEFT JOIN (${sessions}) s USING (harness,session)
      WHERE w.start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    ) ARRAY JOIN parts AS part GROUP BY ALL ORDER BY t DESC LIMIT 12`,
		repositories: projectNames,
	},
	"system/sources": {
		events: `SELECT stream s,status st,reason why,observed_at o,latest_at t,events n,covered c,expected z
    FROM ui_ingestion_health
    WHERE days=7
    ORDER BY observed_at DESC`,
		counts: `SELECT 'task_cache_events' k,sum(requests) n,maxOrNull(hour) x
    FROM task_cache_events
    UNION ALL SELECT 'subscription_quota_samples',count(),maxOrNull(ingested_at)
    FROM subscription_quota_samples`,
	},
} satisfies Record<string, Record<string, string>>;

/** A fixed set of dashboard reads. */
export type Page = keyof typeof pages;
