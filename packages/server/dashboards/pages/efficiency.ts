import { spendScale } from "../../src/shared/spend";
// What share of spend writes net-new product code.

import { identity, shown, today } from "./shared";

const buckets = ["build", "overhead", "fix", "meta"];
const week = (value: string) => `sum(${value}) OVER (ORDER BY x ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)`;

/**
 * Each of the last `days` complete UTC days' spend split into four disjoint buckets, oldest first: `meta`, everything
 * in a `meta_repos` repository; else `fix`, a session's share on PRs that fix an escaped bug; else `build`,
 * implementing; else `overhead`. `week_*` totals the seven days ending on each. The `sub_` columns are subscription
 * dollars, which omit the API value `unmapped` counts.
 */
export const efficiency = (days: number) => `SELECT x, ${buckets.flatMap((b) => [b, `sub_${b}`]).join(", ")},
  total, sub_total, incomplete, unmapped, toBool(notEmpty({meta_repos:Array(String)})) AS has_meta,
  ${week("build")} AS week_build, ${week("sub_build")} AS week_sub_build,
  ${week("total")} AS week_total, ${week("sub_total")} AS week_sub_total,
  100 * week_build / nullIf(week_total, 0) AS net_new_pct,
  100 * week_sub_build / nullIf(week_sub_total, 0) AS sub_net_new_pct,
  toBool(${week("incomplete")} = 0) AS spend_complete,
  toBool(spend_complete AND ${week("unmapped")} < 1e-6) AS sub_spend_complete
FROM (
  SELECT x, ${buckets.map((b) => `sum(usd * ${b}_share) AS ${b}, sum(sub_usd * ${b}_share) AS sub_${b}`).join(", ")},
    sum(usd) AS total, sum(sub_usd) AS sub_total, countIf(NOT exact) AS incomplete, sum(unmapped_usd) AS unmapped
  FROM (
    WITH ${identity}, (SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
      if(repository_id != 0, repository_id, arrayLast(x -> x.1 <= named_at, aliases[repository]).2) AS id,
      -- As in ui_spend, cap a session's parts at its total.
      arraySum(m -> m.cost, models) AS recorded, ${spendScale},
      arrayFilter(m -> mapContains(multipliers, ifNull(m.model, '')), models) AS mapped,
      arrayCount(n -> (id, n) IN (
        SELECT fix_repository_id, fix FROM v_breakage_links WHERE fix != 0 AND at <= now64(3)
      ), pulls) AS fixes
    SELECT toDate(start) AS x, cost AS usd, cost_complete AS exact,
      arraySum(m -> m.cost / multipliers[ifNull(m.model, '')], mapped) * scale AS sub_usd,
      greatest(0, cost - arraySum(m -> m.cost, mapped) * scale) AS unmapped_usd,
      toFloat64(has({meta_repos:Array(String)}, lower(${shown}))) AS meta_share,
      (1 - meta_share) * fixes / greatest(length(pulls), 1) AS fix_share,
      if(role = 'implementing', 1 - meta_share - fix_share, 0) AS build_share,
      if(role = 'implementing', 0, 1 - meta_share - fix_share) AS overhead_share
    FROM v_priced_sessions
    WHERE start >= ${today} - ${days} AND start < ${today}
  )
  GROUP BY x
  ORDER BY x WITH FILL FROM ${today} - ${days} TO ${today}
)
ORDER BY x`;
