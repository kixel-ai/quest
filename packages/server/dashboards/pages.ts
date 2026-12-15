// Fixed read sets. Only the current tab needs its detail queries, and the
// browser never supplies SQL. Common projections use r for repository,
// n for number or count, x for time, t for title and s for state.
import { STREAMS } from "../src/health";
import * as outcomes from "./outcomes";
import * as routing from "./routing";

const legacy = {
	overview: {
		releases: `SELECT upstream_repository, tag, repository, input_name, current, lag_seconds
    FROM ui_release_propagation
    ORDER BY upstream_repository, current, repository, input_name`,
		repositories: `SELECT r.shown AS r, a.archived AS archived, s.began AS seeded,
     t.last_push AS tree, p.last_pull AS pull
    FROM v_repositories r
    INNER JOIN (SELECT repository_id, argMax(archived,at) archived FROM app_repositories FINAL WHERE admitted GROUP BY repository_id) a USING (repository_id)
    LEFT JOIN (SELECT repository_id,toNullable(began) began FROM issue_seeds FINAL) s USING (repository_id)
    LEFT JOIN (SELECT repository_id,maxOrNull(pushed_at) last_push FROM quest_trees FINAL GROUP BY repository_id) t USING (repository_id)
    LEFT JOIN (SELECT repository_id,maxOrNull(updated_at) last_pull FROM pulls FINAL GROUP BY repository_id) p USING (repository_id)
    ORDER BY r.shown`,
		issues: `SELECT r.shown AS r, number n, title t, toBool(has(labels,'quest')) AS imported, toBool(has(labels,'bug')) AS bug
    FROM ui_open_issues i INNER JOIN v_repositories r USING (repository_id) WHERE r.admitted ORDER BY number DESC`,
		quests: `SELECT repository r, milestone m, title t, path p, size z, state s, requires dep, waits, kind
    FROM v_quests WHERE kind='quest' OR path = concat('quest/',milestone,'/README.md') ORDER BY repository, milestone, path`,
		prs: `SELECT repository r, number n, title t, draft d, auto_merge, merge_queue, waiting w, waits, quest q, review_outcome o, updated_at u, base, head_sha
    FROM v_open_prs ORDER BY updated_at DESC`,
		gaps: `SELECT stream s,status st,reason why,observed_at o
    FROM ui_ingestion_health
    WHERE days=1 AND stream IN (${STREAMS.map((s) => `'${s}'`).join(",")})
    ORDER BY stream`,
		polls: `SELECT if(r.shown='',q.repository,r.shown) r, base,at x,entries.number members, arrayMap(i -> isNotNull(i.testing_since),entries) testing
    FROM ui_queue_backlog q LEFT JOIN v_repositories r USING(repository_id)`,
		traffic: `SELECT if(v.shown='',q.repository,v.shown) r,base,number n,candidate,state s, at x,duration_ms ms, reason why
    FROM queue_events q LEFT JOIN v_repositories v USING(repository_id)
    WHERE at >= now64(3)-INTERVAL 14 DAY ORDER BY at DESC,ingested_at DESC LIMIT 40 BY r`,
		changes: `SELECT repository r,day x,merged m,fix_count f,revert_count v
    FROM ui_merges
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14
    ORDER BY day`,
		prices: `SELECT repository r, day x,sum(spend) a, sumOrNull(sub_spend) c, sum(incomplete_count) i, sumMap(incomplete_reasons) reasons, round(sumIf(spend, isNull(sub_spend)),4) un
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14
    GROUP BY repository,day
    ORDER BY day`,
		quality: `WITH coalesce(landed.at, bugs.culprit_merged) AS landed_at
    SELECT culprit_repository r,culprit n,culprit_title t,fix_repository b,fix f,found_at x,severity s,found a,
      round(fix_cost,2) c,dateDiff('second',landed_at,found_at)/86400 l
    FROM v_escaped_bugs bugs
    LEFT JOIN (SELECT repository_id,number,toNullable(landed_at) AS at FROM v_landed WHERE repository_id!=0) landed
      ON landed.repository_id=bugs.culprit_repository_id AND landed.number=bugs.culprit
    WHERE found_at BETWEEN toDate(now(), 'UTC')-14 AND now64(3) AND (landed_at IS NULL OR found_at>=landed_at)
    ORDER BY found_at DESC`,
		budget: `SELECT toDate(start) x,count() n,round(sum(gate_queue_ms)/3600000,2) g
    FROM v_sessions
    WHERE start>=toDate(now(), 'UTC')-14
    GROUP BY x
    ORDER BY x`,
		beats: `SELECT host h,host_status s, last_heartbeat_at x,sessions n,reviews r
    FROM ui_host_coverage
    WHERE days=1 AND host!='(unknown)'
    ORDER BY sessions DESC`,
		plans: `SELECT provider p, pool o, account a, window w, max(at) x, argMax((used_percent, resets_at, monthly_usd), at) AS t,
      tupleElement(t, 1) u, tupleElement(t, 2) r, tupleElement(t, 3) m
    FROM subscription_quota_samples
    WHERE at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)+INTERVAL 5 MINUTE
    GROUP BY provider, pool, account, window
    ORDER BY pool, account, window`,
		work: `SELECT host h, hour x,round(cpu_pct,1) c, round(peak_ram_pct,1) m,round(disk_free_bytes/1073741824,1) d, round(disk_free_pct,1) f,cores k,round(io_stall_pct,2) i,round(peak_load_per_core,2) l,active_agents a,active_gates g,queued_gates q
    FROM ui_host_saturation
    WHERE days=7
    ORDER BY hour`,
	},
	book: {
		oldest: `SELECT repository r,milestone m,quests_7d_ago n
    FROM v_milestones`,
	},
	watch: {
		recent: `SELECT repository r,role,model,effort,host,start, end AS finished,cost
    FROM v_sessions
    ORDER BY end DESC LIMIT 12`,
	},
	queue: {
		queueTimes: `SELECT repository r,day x,base,round(p95_wait_ms) w,round(p95_build_ms) b
    FROM ui_queue_timings
    WHERE days=30 AND day>=toDate(now(), 'UTC')-7
    ORDER BY day`,
	},
	models: {
		merges: outcomes.merges("30", "true"),
		decisions: outcomes.decisions("30", "true"),
		models: `SELECT role r,model m,effort e, size z, sessions n,spend_usd_complete complete,round(spend_usd,2) a,round(sub_spend_usd,2) c,reviewed_pulls p,round(rounds_per_pull,2) l, round(first_round_findings_per_pull,2) f,merged_7d d,escaped_7d b
    FROM ui_models
    ORDER BY sessions DESC`,
		dailyModel: `SELECT role r,model m,effort e,size z,toDate(start) x,count() n FROM v_priced_sessions
    WHERE start>=toDate(now(), 'UTC')-14 AND start<toDate(now(), 'UTC') GROUP BY ALL ORDER BY x`,
		writers: routing.writers("true"),
		reviewers: routing.reviewers("true"),
		experiments: routing.experiments("true"),
		coverage: routing.coverage("true", "30"),
		shifts: `SELECT model m,day x,sum(spend) a,sumOrNull(sub_spend) c
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14 AND day<toDate(now(), 'UTC')
    GROUP BY model,day
    ORDER BY day`,
	},
	cost: {
		wasted: outcomes.wasted("30", "true"),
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
	},
	CI: {
		ci: `SELECT repository r,workflow w, job j,runs n,failures f,regressions b,round(p95_wall_ms) t,round(cpu_hours,2) h, nix_built_paths p
    FROM ui_ci_runs
    WHERE days=7
    ORDER BY b DESC,runs DESC LIMIT 26`,
		benchmark: `SELECT repository r, benchmark t, measure m,unit u,value v,round(change_pct,1) b,at x
    FROM ui_benchmarks
    WHERE days=7 AND change_pct IS NOT NULL
    ORDER BY abs(change_pct) DESC LIMIT 16`,
		flakes: `SELECT repository r,task k,test t,flaky f,executions n
    FROM ui_flakes
    WHERE days=7 AND flaky>0
    ORDER BY flaky DESC LIMIT 12`,
	},
	Plans: {
		quota: `SELECT resource r,host h, argMax(remaining_pct,hour) p,max(hour) x
    FROM ui_quota
    WHERE days=7
    GROUP BY r,h
    ORDER BY x DESC`,
	},
	Caches: {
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
	commands: {
		cpu: `SELECT host h,repository r,command c,sum(runs) n,round(sum(cpu_hours),2) t, round(max(peak_ram_bytes)/1073741824,1) m,sum(failures) f
    FROM ui_host_commands
    WHERE days=7
    GROUP BY ALL
    ORDER BY t DESC LIMIT 22`,
		waits: `SELECT host h, repository r, command c, reason y, sum(waits) n, round(sum(wait_seconds),1) t
    FROM ui_host_waits
    WHERE days=7
    GROUP BY ALL
    ORDER BY t DESC LIMIT 30`,
	},
	data: {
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
	},
} satisfies Record<string, Record<string, string>>;

// Keep the same complete UTC days as the dashboard charts. A calendar row
// preserves quiet days even when none of the activity streams has data.
const activity = `SELECT repository, day, merged AS merges, 0 AS escapes, 0. AS spend,NULL AS sub_spend
 FROM ui_merges WHERE days=30
 UNION ALL SELECT repository,toDate(found_at),0,1,0.,NULL FROM ui_bugs WHERE days=30
 UNION ALL SELECT repository,day,0,0,spend,sub_spend FROM ui_spend WHERE days=30`;
const today = "toDate(now(),'UTC')";
const totals =
	"sum(merges) AS merged, sum(escapes) AS escaped, round(sum(spend),2) AS spent, round(sumOrNull(sub_spend),2) AS sub_spent";
// Resolve older telemetry by the name held when the session was recorded,
// just as ui_spend does, so a rename moves counts and spend together.
const sessions = `WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
 (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders,
 if(repository_id!=0, repository_id, arrayLast(x -> x.1<=named_at,aliases[repository]).2) AS id
 SELECT *, multiIf(mapContains(names,id),names[id],holders[repository]=0,repository,
 concat(repository,' (id ',toString(id),')')) AS shown FROM v_sessions`;
const trends = (project: boolean) => `SELECT x, ${totals},sum(n) AS sessions,sum(g) AS gate_queue_ms FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x,0 AS merges,0 AS escapes,0. AS spend,NULL AS sub_spend,0 AS n,0 AS g FROM numbers(14)
 UNION ALL SELECT day,merges,escapes,spend,sub_spend,0,0 FROM (${activity}) WHERE ${project ? "repository={repo:String} AND" : ""} day>=${today}-14 AND day<${today}
 UNION ALL SELECT toDate(start),0,0,0.,NULL,1,gate_queue_ms FROM ${project ? `(${sessions})` : "v_sessions"}
 WHERE ${project ? "shown={repo:String} AND" : ""} start>=${today}-14 AND start<${today}
 ) GROUP BY x ORDER BY x`;

const admitted = "(SELECT shown FROM v_repositories WHERE admitted)";
const fresh = (time: string) => `${time} BETWEEN now64(3)-toIntervalMinute({stall:UInt32}) AND now64(3)`;
// Match classifyPulls against the same history as Projects. A fresh poll,
// even an empty one, supersedes earlier events for the current head.
const open = `SELECT p.*, ifNull(p.auto_merge,false) OR ifNull(p.merge_queue,false) OR
 if(${fresh("e.x")} AND e.x>poll.x, e.s IN ('queued','testing'), has(poll.members,p.number)) AS queued
 FROM v_open_prs p
 LEFT JOIN (SELECT r,base AS poll_base,x,members FROM (${legacy.overview.polls}) WHERE ${fresh("x")}) poll
 ON p.repository=poll.r AND p.base=poll.poll_base
 LEFT JOIN (SELECT r,base AS event_base,n,candidate,s,x FROM (${legacy.overview.traffic})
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
 FROM (${legacy.overview.repositories}) inventory
 LEFT JOIN (SELECT repository r,countIf(draft) AS draft_count,countIf(NOT draft AND NOT queued) AS ready,
 countIf(NOT draft AND queued) AS merging,countIf(waiting>0) AS waiting_count,sum(maintainer_waiting) AS maintainers
 FROM (${open}) GROUP BY r) p USING(r)
 LEFT JOIN (SELECT repository r,sumMapIf(map(state,toUInt64(1)),kind='quest') AS states,sum(maintainer_waiting) AS maintainers
 FROM v_quests GROUP BY r) q USING(r)
 LEFT JOIN (SELECT repository r,${totals} FROM (${activity}) WHERE day>=${today}-7 AND day<${today} GROUP BY r) metrics USING(r)
 LEFT JOIN (SELECT r,countIf(NOT imported) AS imports FROM (${legacy.overview.issues}) GROUP BY r) untriaged USING(r)
 ORDER BY r`;

const failing = "(failures>0 AND failures*2>=runs)";
const ci = (filter: string) => `SELECT repository r,workflow w,job j,runs n,failures f,regressions b,
 round(p95_wall_ms) t,round(cpu_hours,2) h,nix_built_paths p FROM ui_ci_runs
 WHERE days=7 AND (${filter}) ORDER BY ${failing} DESC, regressions DESC, failures DESC, runs DESC LIMIT 100`;

const attention = {
	pulse: trends(false),
	needsMe: `SELECT * FROM (
 SELECT repository r,number n,title t,quest q,draft d,review_outcome o,afk_unsure,wait_items,updated_at u,url,
 if(draft,1,0) AS priority FROM (${open})
 WHERE maintainer_waiting>0 OR (NOT draft AND (afk_unsure OR (review_outcome='passed' AND NOT queued)))
 UNION ALL SELECT repository,NULL,title,path,NULL,NULL,false,wait_items,pushed_at,url,2
 FROM v_quests WHERE maintainer_waiting>0 AND repository IN ${admitted}
 ) ORDER BY priority,u DESC LIMIT 100`,
	ciFailing: ci(`(runs>=3 AND ${failing}) OR regressions>0`),
	queueBacklogs: `SELECT * FROM (SELECT r,base,x,length(members) AS depth,NOT (${fresh("x")}) AS stale,
 NULL AS n,NULL AS reason FROM (${legacy.overview.polls}) WHERE r IN ${admitted} AND (depth>=10 OR stale)
 UNION ALL SELECT repository,base,dropped_at,NULL,false,number,drop_reason FROM (${withDrop}) WHERE dropped_at IS NOT NULL) ORDER BY x DESC LIMIT 100`,
	wastedChurn: `SELECT repository r,uniqExact((repository_id,number)) closed_prs,
 round(sum(spend_usd),2) wasted_usd,sumOrNull(sub_spend_usd) sub_wasted_usd
 FROM v_wasted_spend WHERE NOT landed AND ended_at BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
 GROUP BY r HAVING closed_prs>=3 OR wasted_usd>0 ORDER BY wasted_usd DESC,closed_prs DESC LIMIT 20`,
	stalePRs: `SELECT repository r,number n,title t,updated_at u,count() OVER () AS total
 FROM v_open_prs WHERE repository IN ${admitted} AND updated_at<now64(3)-INTERVAL 7 DAY ORDER BY updated_at LIMIT 10`,
	hosts: legacy.overview.beats,
	gaps: legacy.overview.gaps,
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
	polls: `SELECT * FROM (${legacy.overview.polls}) WHERE r={repo:String} LIMIT 100`,
	traffic: `SELECT * FROM (${legacy.overview.traffic}) WHERE r={repo:String}`,
	queueTimes: `SELECT * FROM (${legacy.queue.queueTimes}) WHERE r={repo:String} LIMIT 1000`,
	trends: trends(true),
	issues: `SELECT * FROM (${legacy.overview.issues}) WHERE r={repo:String} AND NOT imported AND
 {repo:String} IN (SELECT shown FROM v_repositories INNER JOIN issue_seeds FINAL USING(repository_id)) LIMIT 1000`,
	ci: ci("repository={repo:String}"),
};

const { overview, models, cost } = legacy;
const bounded = (sql: string) => `SELECT * FROM (${sql}) LIMIT 1000`;

/** Fixed reads for each legacy page and independently loaded view. */
export const pages = {
	...legacy,
	attention,
	projects: {
		repoSummary,
		milestones: `SELECT repository r,milestone m,${states} FROM v_quests WHERE kind='quest' AND repository IN ${admitted} GROUP BY r,m ORDER BY r,m LIMIT 5000`,
		releases: overview.releases,
	},
	project,
	"models/summary": {
		models: bounded(models.models),
		dailyModel: bounded(models.dailyModel),
		writers: bounded(models.writers),
	},
	"models/reviewers": { reviewers: bounded(models.reviewers) },
	"models/decisions": { decisions: bounded(models.decisions) },
	"models/experiments": { experiments: bounded(models.experiments) },
	"models/coverage": { prCoverage: bounded(models.coverage) },
	"models/spend": {
		...cost,
		wasted: bounded(cost.wasted),
		shifts: bounded(models.shifts),
		prices: bounded(overview.prices),
	},
	"models/quality": {
		merges: models.merges,
		quality: bounded(overview.quality),
		changes: bounded(overview.changes),
	},
	"system/fleet": { beats: overview.beats, work: bounded(overview.work) },
	"system/plans": { ...legacy.Plans, plans: overview.plans },
	"system/ci": { ...legacy.CI, ci: ci("true") },
	"system/caches": legacy.Caches,
	"system/commands": legacy.commands,
	"system/sources": legacy.data,
} satisfies Record<string, Record<string, string>>;

/** A fixed set of dashboard reads. */
export type Page = keyof typeof pages;
