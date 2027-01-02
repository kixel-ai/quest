import { UNATTRIBUTED } from "../../src/endpoints/task-cache";
import { HOST, type Query, REPO, REPO_ID, shown, WINDOW } from "./shared";

export const caches = {
	promptCache: {
		title: "Estimated prompt-cache savings",
		description:
			"Cached input tokens valued at the difference between standard cached and uncached API list prices for known models.",
		sql: `SELECT host, ${shown()} AS repository, harness, model, cache_read_tokens, unpriced_cache_read_tokens,
			estimated_savings_usd, estimated_savings_usd_complete
			FROM (SELECT * FROM ui_prompt_cache WHERE ${WINDOW} AND ${HOST} AND ${REPO_ID})
			ORDER BY cache_read_tokens DESC, host, repository, harness, model`,
	},
	taskCacheRepos: {
		title: "Remote task cache by repository",
		description:
			"Counts each unit in a completed lookup. All lookups group unrecognized anonymous repository and task pairs under Unattributed. Estimated wall seconds saved come from the runs that produced the hits. The reporting window starts at the top of the hour.",
		sql: `SELECT repository, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved
			FROM ui_task_cache AS c WHERE ${WINDOW} AND ${REPO} AND ({lookups:String} = 'all' OR authenticated)
			GROUP BY repository ORDER BY lookups DESC, repository`,
	},
	taskCacheTasks: {
		title: "Remote task cache by task",
		description:
			"Flags tasks seen in at least 20 requests with a per-unit hit rate below 10% among the selected lookups. Estimated wall seconds saved come from the producing runs.",
		sql: `SELECT repository, task, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved,
			if(repository != '${UNATTRIBUTED}' AND sum(c.requests) >= 20 AND hit_pct < 10, 'Low hit rate', '') AS status
			FROM ui_task_cache AS c WHERE ${WINDOW} AND ${REPO} AND ({lookups:String} = 'all' OR authenticated)
			GROUP BY repository, task ORDER BY status DESC, lookups DESC, repository, task`,
	},
} satisfies Record<string, Query>;
