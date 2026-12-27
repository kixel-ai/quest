import { beats, identity, projectNames, sessions, shown } from "./shared";

// Each gate or wait names the ID its session had then, which a resume may since have replaced.
const named = `SELECT harness,arrayJoin(snapshots) AS session,shown FROM (${sessions})`;

const gates = `WITH ${identity}, arrayLast(x -> x.1<=start,aliases[ifNull(repository,'')]).2 AS id
 SELECT *, if(repository IS NULL, nullIf(s.shown,''), ${shown}) AS project
 FROM host_gate_runs AS g FINAL
 LEFT JOIN (${named}) s USING (harness,session)
 WHERE start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)`;

export const systemFleet = {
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
      FROM host_admit_waits w FINAL LEFT JOIN (${named}) s USING (harness,session)
      WHERE w.start BETWEEN now64(3)-INTERVAL 7 DAY AND now64(3)
    ) ARRAY JOIN parts AS part GROUP BY ALL ORDER BY t DESC LIMIT 12`,
	repositories: projectNames,
};
