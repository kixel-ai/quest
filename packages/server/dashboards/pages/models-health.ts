import * as routing from "../routing";
import { today } from "./shared";

const modelDurations = `SELECT model m,recent_sessions rn,baseline_sessions bn,recent_p50 rp,recent_p90 r90,baseline_p50 bp,baseline_p90 b90,latest_at fresh FROM v_model_durations ORDER BY model`;

export const modelsHealth = {
	durations: modelDurations,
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
};
