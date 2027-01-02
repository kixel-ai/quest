export const systemCaches = {
	ratios: `SELECT repository r, task k, sum(hits) h, sum(lookups) n, round(sum(saved_seconds)) s
    FROM ui_task_cache
    WHERE days=7 AND authenticated
    GROUP BY ALL
    ORDER BY n DESC LIMIT 18`,
};
