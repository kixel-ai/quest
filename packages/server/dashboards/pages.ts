// Fixed read sets. Only the current tab needs its detail queries, and the
// browser never supplies SQL. Common projections use r for repository,
// n for number or count, x for time, t for title and s for state.
import { STREAMS } from "../src/health";
import * as outcomes from "./outcomes";
import * as routing from "./routing";

const releases = `SELECT upstream_repository, tag, repository, input_name, current, lag_seconds
    FROM ui_release_propagation
    ORDER BY upstream_repository, current, repository, input_name`;
const repositories = `SELECT r.shown AS r, a.archived AS archived, s.began AS seeded,
     t.last_push AS tree, p.last_pull AS pull
    FROM v_repositories r
    INNER JOIN (SELECT repository_id, argMax(archived,at) archived FROM app_repositories FINAL WHERE admitted GROUP BY repository_id) a USING (repository_id)
    LEFT JOIN (SELECT repository_id,toNullable(began) began FROM issue_seeds FINAL) s USING (repository_id)
    LEFT JOIN (SELECT repository_id,maxOrNull(pushed_at) last_push FROM quest_trees FINAL GROUP BY repository_id) t USING (repository_id)
    LEFT JOIN (SELECT repository_id,maxOrNull(updated_at) last_pull FROM pulls FINAL GROUP BY repository_id) p USING (repository_id)
    ORDER BY r.shown`;
const issues = `SELECT r.shown AS r, number n, title t, toBool(has(labels,'quest')) AS imported, toBool(has(labels,'bug')) AS bug
    FROM ui_open_issues i INNER JOIN v_repositories r USING (repository_id) WHERE r.admitted ORDER BY number DESC`;
const polls = `SELECT if(r.shown='',q.repository,r.shown) r, base,at x,entries.number members, arrayMap(i -> isNotNull(i.testing_since),entries) testing
    FROM ui_queue_backlog q LEFT JOIN v_repositories r USING(repository_id)`;
const traffic = `SELECT if(v.shown='',q.repository,v.shown) r,base,number n,candidate,state s, at x,duration_ms ms, reason why
    FROM queue_events q LEFT JOIN v_repositories v USING(repository_id)
    WHERE at >= now64(3)-INTERVAL 14 DAY ORDER BY at DESC,ingested_at DESC LIMIT 40 BY r`;
const queueTimes = `SELECT repository r,day x,base,round(p95_wait_ms) w,round(p95_build_ms) b
    FROM ui_queue_timings
    WHERE days=30 AND day>=toDate(now(), 'UTC')-7
    ORDER BY day`;
const beats = `SELECT host h,host_status s, last_heartbeat_at x,sessions n,reviews r
    FROM ui_host_coverage
    WHERE days=1 AND host!='(unknown)'
    ORDER BY sessions DESC`;
const gaps = `SELECT stream s,status st,reason why,observed_at o
    FROM ui_ingestion_health
    WHERE days=1 AND stream IN (${STREAMS.map((s) => `'${s}'`).join(",")})
    ORDER BY stream`;
const modelThroughput = `WITH recent AS (
 SELECT model,sum(active_sessions) n,sum(output_tokens)/(sumOrNull(active_ms)/1000) throughput,quantileExactInclusiveMerge(0.5)(p50_duration_state) p50,
 quantileExactInclusiveMerge(0.9)(p90_duration_state) p90,quantileExactInclusiveMerge(0.5)(reviewing_p50_duration_state) reviewing_p50,
 quantileExactInclusiveMerge(0.9)(reviewing_p90_duration_state) reviewing_p90,max(latest_at) latest_at
 FROM v_model_throughput WHERE hour>=now()-INTERVAL 2 HOUR GROUP BY model
), baseline AS (
 SELECT model,sum(active_sessions) n,sum(output_tokens)/(sumOrNull(active_ms)/1000) throughput,quantileExactInclusiveMerge(0.5)(p50_duration_state) p50,
 quantileExactInclusiveMerge(0.9)(p90_duration_state) p90,quantileExactInclusiveMerge(0.5)(reviewing_p50_duration_state) reviewing_p50,
 quantileExactInclusiveMerge(0.9)(reviewing_p90_duration_state) reviewing_p90,max(latest_at) latest_at
 FROM v_model_throughput WHERE hour>=now()-INTERVAL 7 DAY AND hour<now()-INTERVAL 2 HOUR GROUP BY model
)
		SELECT r.model m,r.n rn,r.throughput rt,r.p50 rp,r.p90 r90,r.reviewing_p50 rrp,r.reviewing_p90 rrp90,b.n bn,b.throughput bt,b.p50 bp,b.p90 b90,b.reviewing_p50 brp,b.reviewing_p90 brrp,r.latest_at fresh,
 toBool(r.n>=10 AND b.n>=10 AND r.throughput<0.35*b.throughput) degraded
FROM recent r INNER JOIN baseline b USING(model) ORDER BY degraded DESC,r.model`;
const plans = `SELECT provider p, pool o, account a, window w, max(at) x, argMax((used_percent, resets_at, monthly_usd), at) AS t,
      tupleElement(t, 1) u, tupleElement(t, 2) r, tupleElement(t, 3) m
    FROM subscription_quota_samples
    WHERE at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)+INTERVAL 5 MINUTE
    GROUP BY provider, pool, account, window
    ORDER BY pool, account, window`;
const prices = `SELECT repository r, day x,sum(spend) a, sumOrNull(sub_spend) c, sum(incomplete_count) i, sumMap(incomplete_reasons) reasons, round(sumIf(spend, isNull(sub_spend)),4) un
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14
    GROUP BY repository,day
    ORDER BY day DESC`;
const changes = `SELECT repository r,day x,merged m,fix_count f,revert_count v
    FROM ui_merges
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14
    ORDER BY day DESC`;

// Keep the same complete UTC days as the dashboard charts. A calendar row
// preserves quiet days even when none of the activity streams has data.
const activity = `SELECT repository, day, merged AS merges, 0 AS escapes, 0. AS spend,NULL AS sub_spend
 FROM ui_merges WHERE days=30
 UNION ALL SELECT repository,toDate(found_at),0,1,0.,NULL FROM ui_bugs WHERE days=30
 UNION ALL SELECT repository,day,0,0,spend,sub_spend FROM ui_spend WHERE days=30`;
const today = "toDate(now(),'UTC')";
const totals =
	"sum(merges) AS merged, sum(escapes) AS escaped, round(sum(spend),2) AS spent, round(sumOrNull(sub_spend),2) AS sub_spent";
// Dashboard links follow a repository through renames. Reports still group by the
// recorded name, so resolve each event before aggregating dashboard rows only.
const identity = `(SELECT aliases FROM v_alias_lookup) AS aliases,
 (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders`;
const shown = `multiIf(mapContains(names,id),names[id],holders[repository]=0,repository,
 concat(repository,' (id ',toString(id),')'))`;
const sessions = `WITH ${identity},
 if(repository_id!=0, repository_id, arrayLast(x -> x.1<=named_at,aliases[repository]).2) AS id
 SELECT *, ${shown} AS shown FROM v_sessions`;

// A gate can run outside its caller's checkout. Resolve explicit names at gate
// start and inherit the session's identity only when the gate omits its name.
const gates = `WITH ${identity}, arrayLast(x -> x.1<=start,aliases[ifNull(repository,'')]).2 AS id
 SELECT *, if(repository IS NULL, nullIf(s.shown,''), ${shown}) AS project
 FROM host_gate_runs AS g FINAL
 LEFT JOIN (SELECT harness,session,shown FROM (${sessions})) s USING (harness,session)
 WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)`;
const trends = (project: boolean) => `SELECT x, ${totals},sum(n) AS sessions,sum(g) AS gate_queue_ms FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x,0 AS merges,0 AS escapes,0. AS spend,NULL AS sub_spend,0 AS n,0 AS g FROM numbers(14)
 UNION ALL SELECT day,merges,escapes,spend,sub_spend,0,0 FROM (${activity}) WHERE ${project ? "repository={repo:String} AND" : ""} day>=${today}-14 AND day<${today}
 UNION ALL SELECT toDate(start),0,0,0.,NULL,1,gate_queue_ms FROM ${project ? `(${sessions})` : "v_sessions"}
 WHERE ${project ? "shown={repo:String} AND" : ""} start>=${today}-14 AND start<${today}
 ) GROUP BY x ORDER BY x`;

const admitted = "(SELECT shown FROM v_repositories WHERE admitted)";
const projectNames = "SELECT shown AS r FROM v_repositories WHERE admitted";
const fresh = (time: string) => `${time} BETWEEN now64(3)-toIntervalMinute({stall:UInt32}) AND now64(3)`;
// Match classifyPulls against the same history as Projects. A fresh poll,
// even an empty one, supersedes earlier events for the current head.
const open = `SELECT p.*, ifNull(p.auto_merge,false) OR ifNull(p.merge_queue,false) OR
 if(${fresh("e.x")} AND e.x>poll.x, e.s IN ('queued','testing'), has(poll.members,p.number)) AS queued
 FROM v_open_prs p
 LEFT JOIN (SELECT r,base AS poll_base,x,members FROM (${polls}) WHERE ${fresh("x")}) poll
 ON p.repository=poll.r AND p.base=poll.poll_base
 LEFT JOIN (SELECT r,base AS event_base,n,candidate,s,x FROM (${traffic})
 LIMIT 1 BY r,event_base,n,candidate) e
 ON p.repository=e.r AND p.base=e.event_base AND p.number=e.n AND p.head_sha=e.candidate
 WHERE p.repository IN ${admitted}`;
// Event history is sampled separately. A drop on the current head can
// remain actionable long after newer events push it out of that sample.
const withDrop = `SELECT p.*, e.x AS dropped_at,e.why AS drop_reason FROM (${open}) p
 LEFT JOIN (
 SELECT * FROM (
 SELECT if(v.shown='',q.repository,v.shown) r,base,number n,candidate,toNullable(at) x,state,reason why
 FROM queue_events q LEFT JOIN v_repositories v USING(repository_id)
 ORDER BY at DESC,ingested_at DESC LIMIT 1 BY r,base,n,candidate
 ) WHERE state='dropped'
 ) e ON p.repository=e.r AND p.base=e.base AND p.number=e.n AND p.head_sha=e.candidate AND NOT p.queued`;
const states = "sumMap(map(state,toUInt64(1))) AS states";
const repoSummary = `SELECT r,archived,seeded,tree,pull,if(isNull(seeded),NULL,imports) AS imports,
 draft_count AS draft,ready,merging,p.waiting_count AS waiting,p.maintainers+q.maintainers AS maintainer_waiting,
 states,merged,escaped,spent,sub_spent
 FROM (${repositories}) inventory
 LEFT JOIN (SELECT repository r,countIf(draft) AS draft_count,countIf(NOT draft AND NOT queued) AS ready,
 countIf(NOT draft AND queued) AS merging,countIf(waiting>0) AS waiting_count,sum(maintainer_waiting) AS maintainers
 FROM (${open}) GROUP BY r) p USING(r)
 LEFT JOIN (SELECT repository r,sumMapIf(map(state,toUInt64(1)),kind='quest') AS states,sum(maintainer_waiting) AS maintainers
 FROM v_quests GROUP BY r) q USING(r)
 LEFT JOIN (SELECT repository r,${totals} FROM (${activity}) WHERE day>=${today}-7 AND day<${today} GROUP BY r) metrics USING(r)
 LEFT JOIN (SELECT r,countIf(NOT imported) AS imports FROM (${issues}) GROUP BY r) untriaged USING(r)
 ORDER BY r`;

const failing = "(f>0 AND f*2>=n)";
// The preceding week supplies the baseline for the seven displayed days.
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
 ORDER BY ${failing} DESC, b DESC, f DESC, n DESC LIMIT 100`;

const attention = {
	pulse: trends(false),
	needsMe: `SELECT * FROM (
 SELECT repository r,number n,title t,quest q,draft d,review_outcome o,afk_unsure,wait_items,updated_at u,url,
 if(draft,1,0) AS priority FROM (${open})
 WHERE maintainer_waiting>0 OR (NOT draft AND (afk_unsure OR (review_outcome='passed' AND NOT queued)))
 UNION ALL SELECT repository,NULL,title,path,NULL,NULL,false,wait_items,pushed_at,url,2
 FROM v_quests WHERE maintainer_waiting>0 AND repository IN ${admitted}
 ) ORDER BY priority,u DESC LIMIT 100`,
	ciFailing: ci(`(n>=3 AND ${failing}) OR b>0`),
	queueBacklogs: `SELECT * FROM (SELECT r,base,x,length(members) AS depth,NOT (${fresh("x")}) AS stale,
 NULL AS n,NULL AS reason FROM (${polls}) WHERE r IN ${admitted} AND (depth>=10 OR stale)
 UNION ALL SELECT repository,base,dropped_at,NULL,false,number,drop_reason FROM (${withDrop}) WHERE dropped_at IS NOT NULL) ORDER BY x DESC LIMIT 100`,
	wastedChurn: `SELECT repository r,uniqExact((repository_id,number)) closed_prs,
 round(sum(spend_usd),2) wasted_usd,sumOrNull(sub_spend_usd) sub_wasted_usd
 FROM v_wasted_spend WHERE NOT landed AND ended_at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
 GROUP BY r HAVING closed_prs>=3 OR wasted_usd>0 ORDER BY wasted_usd DESC,closed_prs DESC LIMIT 20`,
	stalePRs: `SELECT repository r,number n,title t,updated_at u,count() OVER () AS total
 FROM v_open_prs WHERE repository IN ${admitted} AND updated_at<now64(3)-INTERVAL 7 DAY ORDER BY updated_at LIMIT 10`,
	hosts: beats,
	gaps,
	modelThroughput,
	repoSummary,
	recentSessions: `WITH arrayFirst(x -> isNotNull(x.model) AND (isNull(s.model) OR x.model=s.model),s.models) AS fallback
 SELECT shown r,role,coalesce(s.model,fallback.model) AS model,
 coalesce(s.effort,fallback.effort) AS effort,host,start,end AS finished,cost,pulls,quest,harness
 FROM (${sessions}) s ORDER BY end DESC LIMIT 12`,
};

const project = {
	quests: `SELECT repository r,milestone m,title t,path p,size z,state s,requires dep,waits,wait_items,kind,claim_url,url
 FROM v_quests WHERE repository={repo:String} ORDER BY milestone,path LIMIT 5000`,
	prs: `SELECT repository r,number n,title t,draft d,auto_merge,merge_queue,waiting w,waits,wait_items,afk_unsure,
 quest q,review_outcome o,updated_at u,base,head_sha,url,dropped_at,drop_reason FROM (${withDrop})
 WHERE repository={repo:String} ORDER BY updated_at DESC LIMIT 1000`,
	polls: `SELECT * FROM (${polls}) WHERE r={repo:String} LIMIT 100`,
	traffic: `SELECT * FROM (${traffic}) WHERE r={repo:String}`,
	queueTimes: `SELECT * FROM (${queueTimes}) WHERE r={repo:String} LIMIT 1000`,
	trends: trends(true),
	issues: `SELECT * FROM (${issues}) WHERE r={repo:String} AND NOT imported AND
 {repo:String} IN (SELECT shown FROM v_repositories INNER JOIN issue_seeds FINAL USING(repository_id)) LIMIT 1000`,
	ci: ci("repository={repo:String}"),
};

// Keep searchable tables and chart inputs intact up to the restricted reader's
// result ceiling. Exceeding it would fail the whole tab.
const readerLimit = "LIMIT getSetting('max_result_rows')";

/** Fixed reads for each independently loaded view. */
export const pages = {
	attention,
	projects: {
		repoSummary,
		milestones: `SELECT repository r,milestone m,${states} FROM v_quests WHERE kind='quest' AND repository IN ${admitted} GROUP BY r,m ORDER BY r,m LIMIT 5000`,
		releases,
	},
	project,

	"models/summary": {
		models: `SELECT role r,model m,effort e, size z, sessions n,spend_usd_complete complete,round(spend_usd,2) a,round(sub_spend_usd,2) c,reviewed_pulls p,round(rounds_per_pull,2) l, round(first_round_findings_per_pull,2) f,merged_7d d,escaped_7d b
    FROM ui_models
    ORDER BY sessions DESC ${readerLimit}`,
		dailyModel: `SELECT role r,model m,effort e,size z,toDate(start) x,count() n FROM v_priced_sessions
    WHERE start>=toDate(now(), 'UTC')-14 AND start<toDate(now(), 'UTC') GROUP BY ALL ORDER BY x DESC ${readerLimit}`,
		writers: `${routing.writers("true")} ${readerLimit}`,
	},
	"models/reviewers": { reviewers: `${routing.reviewers("true")} ${readerLimit}` },
	"models/decisions": {
		merges: outcomes.merges("30", "true"),
		decisions: `${outcomes.decisions("30", "true")} LIMIT 1000`,
	},
	"models/experiments": { designs: routing.designs, experiments: `${routing.experiments("true")} LIMIT 1000` },
	"models/coverage": { prCoverage: `${routing.coverage("true", "30")} LIMIT 1000` },
	"models/spend": {
		wasted: `${outcomes.wasted("30", "true")} ${readerLimit}`,
		pools: `SELECT day x, provider p, pool o, accounts n, weekly_burn_percent b, capacity_usd c, seat_usd s, api_usd a,
      api_complete ok, coverage v, gaps g, unknown_intervals u
    FROM v_subscription_cost
    WHERE day>=toDate(now(), 'UTC')-30
    ORDER BY day`,
		costs: `SELECT p.repository r,p.number n,p.title t,round(cost,2) a,round(fix_cost,2) f,round(total_cost,2) c,total_cost_complete ok
    FROM v_pr_cost p INNER JOIN v_landed l
      ON p.repository_id=l.repository_id AND p.number=l.number
      AND if(p.repository_id=0,p.repository,'')=if(l.repository_id=0,l.repository,'')
    WHERE l.landed_at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    ORDER BY total_cost DESC,r,n LIMIT 22`,
		shifts: `SELECT model m,day x,sum(spend) a,sumOrNull(sub_spend) c
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14 AND day<toDate(now(), 'UTC')
    GROUP BY model,day ORDER BY day DESC ${readerLimit}`,
		throughput: modelThroughput,
		prices: `${prices} ${readerLimit}`,
		changes: `${changes} ${readerLimit}`,
		budget: `SELECT toDate(start) x,count() n
    FROM v_sessions
    WHERE start>=toDate(now(), 'UTC')-14
    GROUP BY x
    ORDER BY x`,
		repositories: projectNames,
	},
	"models/quality": {
		quality: `WITH coalesce(landed.at, bugs.culprit_merged) AS landed_at
    SELECT culprit_repository r,culprit n,fix_repository b,fix f,found_at x,found a,
      round(fix_cost,2) c,dateDiff('second',landed_at,found_at)/86400 l
    FROM v_escaped_bugs bugs
    LEFT JOIN (SELECT repository_id,number,toNullable(landed_at) AS at FROM v_landed WHERE repository_id!=0) landed
      ON landed.repository_id=bugs.culprit_repository_id AND landed.number=bugs.culprit
    WHERE found_at BETWEEN toDate(now(), 'UTC')-14 AND now64(3) AND (landed_at IS NULL OR found_at>=landed_at)
    ORDER BY found_at DESC ${readerLimit}`,
		changes: `${changes} ${readerLimit}`,
		repositories: projectNames,
	},
	"system/fleet": {
		beats,
		work: `SELECT * FROM (SELECT host h, hour x,round(cpu_pct,1) c, round(peak_ram_pct,1) m,round(disk_free_bytes/1073741824,1) d, round(disk_free_pct,1) f,cores k,round(io_stall_pct,2) i,round(peak_load_per_core,2) l,active_agents a,active_gates g,queued_gates q
    FROM ui_host_saturation
    WHERE days=7
    ORDER BY hour DESC LIMIT 1000) ORDER BY x`,
	},
	"system/plans": {
		quota: `SELECT resource r,host h, argMax(tuple(100 * (1 - used / nullIf(limit, 0))), at).1 p,max(at) x
    FROM quota_samples FINAL
    WHERE at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    GROUP BY r,h
    ORDER BY x DESC`,
		plans,
	},
	"system/ci": {
		ci: ci("true"),
		benchmark: `SELECT repository r, benchmark t, measure m,unit u,value v,round(change_pct,1) b,at x
    FROM ui_benchmarks
    WHERE days=7 AND change_pct IS NOT NULL
    ORDER BY abs(change_pct) DESC LIMIT 16`,
		flakes: `SELECT repository r,task k,test t,flaky f,executions n
    FROM ui_flakes
    WHERE days=7 AND flaky>0
    ORDER BY flaky DESC LIMIT 12`,
		repositories: projectNames,
	},
	"system/caches": {
		cacheTrend: `SELECT hour x,cache k, sumIf(counter_value,counter='actionHits') h,sumIf(counter_value,counter='actionMisses') m,sum(hits) a,sum(misses) b
    FROM cache_savings
    WHERE hour>=toDate(now(), 'UTC')-14 AND ((cache='mbx' AND counter IN ('actionHits','actionMisses')) OR cache='tasks')
    GROUP BY hour,cache
    ORDER BY hour`,
		cacheMore: `SELECT cache k,counter c,sum(count) n
    FROM ui_host_cache_counts
    WHERE days=7
    GROUP BY ALL
    ORDER BY n DESC`,
		ratios: `SELECT repository r, task k, sum(hits) h, sum(lookups) n, round(sum(saved_seconds)) s
    FROM ui_task_cache
    WHERE days=7 AND authenticated
    GROUP BY ALL
    ORDER BY n DESC LIMIT 18`,
	},
	"system/commands": {
		cpu: `SELECT host h,project r,command c,count() n,round(sumOrNull(cpu_ms)/3600000,2) t,
    round(max(peak_memory_bytes)/1073741824,1) m,countIf(exit!=0 AND NOT cancelled) f
    FROM (${gates}) GROUP BY ALL ORDER BY t DESC LIMIT 22`,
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
    ) ARRAY JOIN parts AS part GROUP BY ALL ORDER BY t DESC LIMIT 30`,
		repositories: projectNames,
	},
	"system/sources": {
		events: `SELECT stream s,status st,reason why,observed_at o,latest_at t,events n,covered c,expected z
    FROM ui_ingestion_health
    WHERE days=7
    ORDER BY observed_at DESC`,
		counts: `SELECT 'transcripts' k,count() n,maxOrNull(ingested_at) x
    FROM transcripts
    UNION ALL SELECT 'otel_spans',count(),maxOrNull(ingested_at)
    FROM otel_spans
    UNION ALL SELECT 'task_cache_events',sum(requests),maxOrNull(hour)
    FROM task_cache_events
    UNION ALL SELECT 'subscription_quota_samples',count(),maxOrNull(ingested_at)
    FROM subscription_quota_samples`,
		catalog: `SELECT table AS name,groupArray(c.name) AS fields FROM system.columns AS c
    WHERE database=currentDatabase() AND table!='schema_migrations' AND NOT startsWith(table,'.inner') GROUP BY table ORDER BY table`,
		repositories,
		plans,
		prices: `${prices} ${readerLimit}`,
	},
} satisfies Record<string, Record<string, string>>;

/** A fixed set of dashboard reads. */
export type Page = keyof typeof pages;
