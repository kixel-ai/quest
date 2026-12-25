// SQL fragments and reads several tabs share.

export const activity = `SELECT repository, day, merged AS merges, 0 AS escapes, 0. AS spend,NULL AS sub_spend
 FROM ui_merges WHERE days=30
 UNION ALL SELECT repository,toDate(found_at),0,1,0.,NULL FROM ui_bugs WHERE days=30
 UNION ALL SELECT repository,day,0,0,spend,sub_spend FROM ui_spend WHERE days=30`;
export const today = "toDate(now(),'UTC')";
const totals =
	"sum(merges) AS merged, sum(escapes) AS escaped, round(sum(spend),2) AS spent, round(sumOrNull(sub_spend),2) AS sub_spent";
/** `totals` over the activity `when` selects, so both weeks come from one scan: planning a second dominated the read. */
export const week = (prefix: string, when: string) =>
	`sumIf(merges,${when}) AS ${prefix}merged, sumIf(escapes,${when}) AS ${prefix}escaped, round(sumIf(spend,${when}),2) AS ${prefix}spent, round(sumOrNullIf(sub_spend,${when}),2) AS ${prefix}sub_spent`;
export const identity = `(SELECT aliases FROM v_alias_lookup) AS aliases,
 (SELECT names FROM v_repository_lookup) AS names, (SELECT holders FROM v_repository_lookup) AS holders`;
export const shown = `multiIf(mapContains(names,id),names[id],holders[repository]=0,repository,
 concat(repository,' (id ',toString(id),')'))`;
export const sessions = `WITH ${identity},
 if(repository_id!=0, repository_id, arrayLast(x -> x.1<=named_at,aliases[repository]).2) AS id
 SELECT *, ${shown} AS shown FROM v_sessions`;

export const trends = (project: boolean) => `SELECT x, ${totals},sum(n) AS sessions,sum(g) AS gate_queue_ms FROM (
 SELECT ${today}-toIntervalDay(number+1) AS x,0 AS merges,0 AS escapes,0. AS spend,NULL AS sub_spend,0 AS n,0 AS g FROM numbers(30)
 UNION ALL SELECT day,merges,escapes,spend,sub_spend,0,0 FROM (${activity}) WHERE ${project ? "repository={repo:String} AND" : ""} day>=${today}-30 AND day<${today}
 UNION ALL SELECT toDate(start),0,0,0.,NULL,1,gate_queue_ms FROM ${project ? `(${sessions})` : "v_sessions"}
 WHERE ${project ? "shown={repo:String} AND" : ""} start>=${today}-30 AND start<${today}
 ) GROUP BY x ORDER BY x`;
export const projectNames = "SELECT shown AS r FROM v_repositories WHERE admitted";

export const readerLimit = "LIMIT getSetting('max_result_rows')";
export const beats = `SELECT host h,host_status s, last_heartbeat_at x,sessions n,reviews r
    FROM ui_host_coverage
    WHERE days=1 AND host!='(unknown)'
    ORDER BY sessions DESC`;
