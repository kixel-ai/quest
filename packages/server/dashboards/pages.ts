// Fixed read sets. Only the current tab needs its detail queries, and the
// browser never supplies SQL. Common projections use r for repository,
// n for number or count, x for time, t for title and s for state.
export const pages = {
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
		prs: `SELECT repository r, number n, title t, draft d, waiting w, waits, quest q, review_outcome o, updated_at u, base, head_sha
    FROM v_open_prs ORDER BY updated_at DESC`,
		gaps: `SELECT stream s,status st,reason why
    FROM ui_ingestion_health
    WHERE days=1 AND status IN ('stale','never-seen','partial')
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
		prices: `SELECT repository r, day x,sum(spend) a, sumOrNull(sub_spend) c, sum(incomplete_count) i, round(sumIf(spend, isNull(sub_spend)),4) un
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
		models: `SELECT role r,model m,effort e, size z, sessions n,spend_usd_complete complete,round(spend_usd,2) a,round(sub_spend_usd,2) c,reviewed_pulls p,round(rounds_per_pull,2) l, round(first_round_findings_per_pull,2) f,merged_7d d,escaped_7d b
    FROM ui_models
    ORDER BY sessions DESC`,
		dailyModel: `SELECT role r,model m,effort e,size z,toDate(start) x,count() n FROM v_priced_sessions
    WHERE start>=toDate(now(), 'UTC')-14 AND start<toDate(now(), 'UTC') GROUP BY ALL ORDER BY x`,
		seats: `SELECT model m,effort e,seat s,size z,sum(pr_count) p,sum(fixed) f,sum(refuted) b,sum(settled) n,round(sumOrNull(sub_cost),2) c
    FROM ui_reviewers
    GROUP BY ALL
    ORDER BY p DESC`,
		assignmentCoverage: `SELECT countIf(missing) AS unknown, count() AS total FROM (
      SELECT repository_id, number, countIf(notEmpty(cohort) AND notEmpty(arm)) = 0 AS missing
      FROM v_session_pulls WHERE repository_id>0 AND role IN ('implementing','iterating')
      AND start>=now64(3)-INTERVAL 14 DAY GROUP BY repository_id,number)`,
		cohorts: `WITH mature AS (SELECT repository_id,number,landed_at FROM v_landed WHERE repository_id>0 AND landed_at <= now64(3)-INTERVAL 7 DAY),
    escaped AS (SELECT DISTINCT b.repository_id AS id,b.culprit AS pr FROM v_breakages b INNER JOIN mature l
    ON b.repository_id=l.repository_id AND b.culprit=l.number WHERE b.at BETWEEN l.landed_at AND l.landed_at+INTERVAL 7 DAY)
    SELECT cohort k, arm a,count() n,round(sum(amount),2) c,
    countIf((id,pr) IN (SELECT repository_id,number FROM mature)) d, countIf((id,pr) IN escaped) b
    FROM (SELECT cohort,arm,repository_id AS id,number AS pr,sum(cost) AS amount FROM v_session_pulls
    WHERE notEmpty(cohort) AND notEmpty(arm) AND repository_id>0 AND role IN ('implementing','iterating')
    AND start>=now64(3)-INTERVAL 14 DAY GROUP BY cohort,arm,id,pr) GROUP BY cohort,arm ORDER BY k,a`,
		shifts: `SELECT model m,day x,sum(spend) a,sumOrNull(sub_spend) c
    FROM ui_spend
    WHERE days=30 AND day>=toDate(now(), 'UTC')-14 AND day<toDate(now(), 'UTC')
    GROUP BY model,day
    ORDER BY day`,
	},
	cost: {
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
    ORDER BY indexOf(['stale','never-seen','partial','quiet','fresh (empty)','fresh'],status),observed_at DESC`,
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

/** A fixed set of dashboard reads. */
export type Page = keyof typeof pages;
