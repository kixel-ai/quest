import { today } from "./shared";

export const systemCaches = {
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
};
