import { UNATTRIBUTED } from "../../src/endpoints/task-cache";
import { HOST, type Query, REPO, REPO_ID, shown, WINDOW } from "./shared";

export const caches = {
	hostCacheEstimates: {
		title: "Estimated task CPU and wall savings",
		description:
			"Hits use the producing run’s recorded baseline when available. Diff skips use the previous 30 UTC days’ median for the same repository, OS, architecture, tier, and task or crate. Whole Cargo task estimates sum crate timings within each run.",
		sql: `SELECT host, repository, os, arch, task, crate, tier,
			outcome AS lookup_or_skip, provenance AS baseline, hits_or_skips, cpu_estimates, wall_estimates,
			estimated_cpu_hours, estimated_wall_seconds FROM ui_host_cache_estimates WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY estimated_cpu_hours DESC NULLS LAST, hits_or_skips DESC, host, task, lookup_or_skip, baseline,
				repository, os, arch, crate, tier`,
	},
	hostCacheCounts: {
		title: "Cache counters and downloaded bytes",
		description:
			"Raw counters from configured mbx and Nix caches, and paths and bytes downloaded from Nix substituters.",
		sql: `SELECT host, cache, nullIf(detail, '') AS substituter,
			counter, count, downloaded_bytes FROM ui_host_cache_counts WHERE ${WINDOW} AND ${HOST}
			ORDER BY host, cache, substituter, counter`,
	},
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
