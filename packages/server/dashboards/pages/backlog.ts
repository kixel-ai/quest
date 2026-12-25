// Repositories' open work: PRs, issues, and merge queues.

import { activity, today, week } from "./shared";

export const releases = `SELECT upstream_repository, tag, repository, input_name, current, lag_seconds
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

const admitted = "(SELECT shown FROM v_repositories WHERE admitted)";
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

export const repoSummary = `SELECT r,archived,seeded,coalesce(untriaged.imports,0) AS imports,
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

export const queueBacklogs = `SELECT * FROM (SELECT r,base,x,length(members) AS depth,NOT (${fresh("x")}) AS stale,
 NULL AS n,NULL AS reason FROM (${polls}) WHERE r IN ${admitted} AND (depth>=10 OR stale)
 UNION ALL SELECT repository,base,dropped_at,NULL,false,number,drop_reason FROM (${withDrop}) WHERE dropped_at IS NOT NULL) ORDER BY x DESC LIMIT 100`;
