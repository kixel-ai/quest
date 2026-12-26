import { PR_SPEND_ACTIVE_MINUTES } from "../../src/health";
import { efficiency } from "./efficiency";
import { projectNames, readerLimit, today, trends } from "./shared";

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

export const modelsSpend = {
	pulse: trends(false),
	efficiency: efficiency(30),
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
};
