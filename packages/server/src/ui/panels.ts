import { UNATTRIBUTED } from "../task-cache";

// Every panel reads the refreshed `ui_*` aggregates with the same SELECT it offers the
// reader for drill-down with quest query, and reports the oldest observation time among its sources.
export const pages = {
	"/": { title: "Overview", panels: ["pulse", "milestones", "burndown", "quests", "claims", "pulls", "prBenchmark"] },
	"/routing": {
		title: "Cost & routing",
		panels: ["spend", "breakdown", "models", "reviewers", "questCost", "prCost", "prBenchmark"],
	},
	"/quality": {
		title: "Bugs & follow-ups",
		panels: ["escapes", "culprits", "finders", "rework", "bugs", "prReviews"],
	},
	"/ops": {
		title: "CI, queue & hosts",
		panels: [
			"queue",
			"drops",
			"benchmarks",
			"flakes",
			"hosts",
			"saturation",
			"workloads",
			"hostCommands",
			"hostWaits",
			"shellCpu",
			"shellExits",
			"hostCacheEstimates",
			"hostCacheCounts",
			"promptCache",
			"quota",
			"taskCacheRepos",
			"taskCacheTasks",
		],
	},
} as const;

/** The remote cache lookup filters, with the default first. */
export const cacheLookupScopes = ["authenticated", "all"] as const;

/** Validated URL filters. Only the selected panel's query uses its applicable filters. */
export function filters(params: URLSearchParams) {
	const days = params.get("days") ?? "7";
	const dimension = params.get("dimension") ?? "repository";
	const number = params.get("pr") || "";
	const lookups = params.get("lookups") ?? cacheLookupScopes[0];
	if (
		!["1", "7", "30"].includes(days) ||
		!["repository", "role", "harness", "model", "effort", "host"].includes(dimension)
	)
		throw new Error("Invalid reporting window or spend dimension");
	if (number && (!/^[1-9][0-9]{0,9}$/.test(number) || Number(number) > 0xffffffff))
		throw new Error("Invalid pull request number");
	if (lookups !== "authenticated" && lookups !== "all") throw new Error("Invalid remote cache lookup filter");
	// Sources carrying a repository ID filter by it: `<name> (id N)` selects ID N whatever its rows' names, `<name> (id 0)`
	// the unresolved rows written under that name, and a plain name the one ID shown under it. Name-only sources compare
	// the label as written, since they cannot tell which repository wrote a name.
	const repo = params.get("repo");
	const marked = repo?.match(/^(.*) \(id (0|[1-9][0-9]{0,19})\)$/);
	if (marked && BigInt(marked[2]!) > 0xffffffffffffffffn) throw new Error("Invalid repository ID");
	const repositoryId = !repo
		? ""
		: !marked
			? ` AND repository_id != 0 AND repository = ${literal(repo)}`
			: marked[2] === "0"
				? ` AND repository_id = 0 AND repository = ${literal(marked[1]!)}`
				: ` AND repository_id = ${marked[2]}`;
	// Hex literals keep arbitrary repository and quest names literal in both ClickHouse and the shell command.
	const equals = (key: string, column: string) => {
		const value = params.get(key);
		return value ? ` AND ${column} = ${literal(value)}` : "";
	};
	return {
		days,
		dimension,
		number,
		window: `days = ${days}`,
		taskCacheScope: lookups === "authenticated" ? " AND authenticated" : "",
		// Daily count charts list every day of the window their source observed, so a quiet day reads as zero rather than
		// a gap; a source that never refreshed observed no days.
		fill: (source: string) => {
			const observed = `(SELECT fromUnixTimestamp64Milli(maxOrNull(observed_ms), 'UTC') FROM ${source} WHERE observed_ms > 0)`;
			return `ORDER BY day WITH FILL FROM ifNull(toDate(${observed} - INTERVAL ${days} DAY, 'UTC'), toDate(0))
				TO ifNull(toDate(${observed}, 'UTC') + 1, toDate(0))`;
		},
		repo: equals("repo", "repository"),
		repositoryId,
		host: equals("host", "host"),
		milestone: equals("milestone", "milestone"),
		state: equals("state", "state"),
		pr: (column = "number") => (number ? ` AND ${column} = ${number}` : ""),
	};
}

/** The label of an ID-keyed row: its repository's, or an unresolved row's name marked `(id 0)`, which the filter reads.
 * Apply it outside the filtered read, so the label never shadows the `repository` column a filter compares. */
function shown(label = "repository") {
	return `if(repository_id = 0, concat(${label}, ' (id 0)'), ${label})`;
}

/** Encode a string as a ClickHouse expression safe to paste into the query helper. */
function literal(value: string) {
	return `unhex('${Buffer.from(value).toString("hex")}')`;
}
type Filters = ReturnType<typeof filters>;
interface Chart {
	x: string;
	y: string[];
	group?: string[];
	band?: [string, string];
}
interface Panel {
	title: string;
	description?: string;
	chart?: Chart | ((days: string) => Chart);
	/** The aggregates it reads. */
	sources: string[];
	sql: (filters: Filters, includeRunKey?: boolean) => string;
}

/**
 * The key ordering milestones as `comparePaths` does: each run of digits zero-padded so it compares by value, `m10`
 * after `m9`, then the raw name.
 */
const MILESTONE_ORDER = `arrayStringConcat(arrayMap(t -> if(match(t, '^[0-9]'), leftPad(t, 20, '0'), t),
	extractAll(milestone, '[0-9]+|[^0-9]+'))), milestone`;

export const panels: Record<(typeof pages)[keyof typeof pages]["panels"][number] | "caches", Panel> = {
	pulse: {
		title: "Cross-repository pulse",
		description:
			"Activity in the selected window. Waiting items are the current entries on open PRs and unparked quests.",
		sources: ["ui_merges", "ui_spend", "ui_bugs", "ui_open_prs", "ui_quests"],
		sql: ({ window, repo }) => `SELECT merged_prs, spend_usd, incomplete_sessions, escaped_bugs,
			prs_waiting + quests_waiting AS open_waiting_items
			FROM (SELECT sum(merged) AS merged_prs FROM ui_merges WHERE ${window}${repo}) AS m,
				(SELECT sum(spend) AS spend_usd, sum(incomplete_count) AS incomplete_sessions FROM ui_spend WHERE ${window}${repo}) AS s,
				(SELECT count() AS escaped_bugs FROM ui_bugs WHERE ${window}${repo}) AS b,
				(SELECT sum(waiting) AS prs_waiting FROM ui_open_prs WHERE observed_ms = 0${repo}) AS p,
				(SELECT sum(waits) AS quests_waiting FROM ui_quests WHERE observed_ms = 0 AND state != 'parked'${repo}) AS q`,
	},
	milestones: {
		title: "Milestone progress",
		description: "Net progress from the open quest count seven days ago. A missing baseline has no percentage.",
		sources: ["ui_milestones"],
		sql: ({ repo, milestone }) => `SELECT repository, milestone, open_quests, ready, claimed, blocked, waiting,
			quests_7d_ago, burned_7d, progress_pct FROM ui_milestones WHERE observed_ms = 0${repo}${milestone} ORDER BY repository, ${MILESTONE_ORDER}`,
	},
	burndown: {
		title: "Milestone burndown",
		chart: { x: "day", y: ["open_quests"], group: ["repository", "milestone"] },
		sources: ["ui_burndown"],
		sql: ({ window, repo, milestone }) => `SELECT day, repository, milestone, open_quests FROM ui_burndown
			WHERE ${window}${repo}${milestone} ORDER BY repository, ${MILESTONE_ORDER}, day DESC`,
	},
	quests: {
		title: "Quests",
		sources: ["ui_quests"],
		sql: ({ repo, milestone, state }) => `SELECT repository, milestone, title, state, size, quest_url, claim_url
			FROM ui_quests WHERE kind = 'quest'${repo}${milestone}${state} ORDER BY repository, ${MILESTONE_ORDER}, path`,
	},
	claims: {
		title: "Quiet claims",
		description:
			"Open quest PRs, least recently updated first, after claimed quests with no open PR (a branch alone, or a closed PR's).",
		sources: ["ui_open_prs", "ui_quests"],
		sql: ({ repo }) => `SELECT repository, title, quest, updated_at, claim_url FROM (
				SELECT repository, number, title, assumeNotNull(quest) AS quest, toNullable(updated_at) AS updated_at,
					pr_url AS claim_url FROM ui_open_prs WHERE notEmpty(quest)
				UNION ALL SELECT repository, 0, title, path, NULL, claim_url FROM ui_quests
					WHERE claimed AND (repository, path) NOT IN (SELECT repository, quest FROM ui_open_prs WHERE notEmpty(quest))
			) WHERE 1${repo} ORDER BY updated_at NULLS FIRST, repository, number, quest`,
	},
	pulls: {
		title: "Open pull requests",
		sources: ["ui_open_prs"],
		sql: ({
			repo,
			pr,
		}) => `SELECT repository, title, dateDiff('second', opened_at, now64(3)) / 86400 AS age_days, waiting,
			review_outcome, pr_url FROM ui_open_prs WHERE observed_ms = 0${repo}${pr()} ORDER BY age_days DESC, repository, number`,
	},
	spend: {
		title: "Daily spend",
		description:
			"Attributed sessions name a quest or PR. Other sessions count toward unclaimed spend. A day with incomplete sessions is a lower bound.",
		chart: { x: "day", y: ["attributed_usd", "unclaimed_usd"] },
		sources: ["ui_spend"],
		sql: ({ window, repo, fill }) => `SELECT day, sum(attributed_spend) AS attributed_usd,
			sum(spend) - attributed_usd AS unclaimed_usd, sum(incomplete_count) AS incomplete_sessions
			FROM ui_spend WHERE ${window}${repo} GROUP BY day ${fill("ui_spend")}`,
	},
	breakdown: {
		title: "Spend by dimension",
		description:
			"Model and effort spend follow each session's recorded per-model costs. Cost they leave unexplained has no model.",
		chart: { x: "day", y: ["spend_usd"], group: ["series"] },
		sources: ["ui_spend"],
		sql: ({
			window,
			repo,
			dimension,
		}) => `SELECT day, ${dimension} AS series, uniqExactMerge(sessions_state) AS sessions,
			sum(spend) AS spend_usd, sum(${dimension === "model" || dimension === "effort" ? "incomplete_parts" : "incomplete_count"}) AS incomplete_costs FROM ui_spend WHERE ${window}${repo}
			GROUP BY day, series ORDER BY series, day DESC WITH FILL STEP -1`,
	},
	models: {
		title: "Model quality and cost",
		description: "Lifetime across repositories. Escape rates use PRs that have had seven days to mature.",
		sources: ["ui_models"],
		sql: () => `SELECT size, role, model, effort, sessions, spend_usd, spend_usd_complete, reviewed_pulls, rounds_per_pull,
			first_round_findings_per_pull, merged_7d, escaped_7d, escape_pct
			FROM ui_models WHERE observed_ms = 0 ORDER BY spend_usd DESC, size, role, model, effort`,
	},
	reviewers: {
		title: "Reviewer returns by seat",
		description:
			"Lifetime. Each reviewer session's cost is split over its recorded rounds. Outcome rates use settled findings.",
		sources: ["ui_reviewers"],
		sql: ({
			repo,
		}) => `SELECT size, harness, model, effort, seat, sum(pr_count) AS prs, sum(finding_count) AS findings,
			sum(fixed) AS fixed_findings, 100 * fixed_findings / nullIf(sum(settled), 0) AS fixed_pct,
			100 * sum(refuted) / nullIf(sum(settled), 0) AS refuted_pct,
			sum(cost) AS spend_usd, spend_usd / prs AS per_pr_usd,
			spend_usd / nullIf(fixed_findings, 0) AS per_fix_usd,
			(sum(incomplete_rounds) = 0)::Bool AS spend_usd_complete,
			spend_usd_complete AS per_pr_usd_complete, spend_usd_complete AS per_fix_usd_complete
			FROM ui_reviewers WHERE observed_ms = 0${repo} GROUP BY size, harness, model, effort, seat
			ORDER BY size, harness, model, effort, seat`,
	},
	questCost: {
		title: "Lifetime cost per quest",
		sources: ["ui_quest_cost"],
		sql: ({
			repo,
		}) => `SELECT repository, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd, total_usd_complete FROM ui_quest_cost
			WHERE observed_ms = 0${repo} ORDER BY total_usd DESC, repository, quest`,
	},
	prCost: {
		title: "Lifetime cost per PR",
		sources: ["ui_pr_cost"],
		sql: ({
			repo,
			pr,
		}) => `SELECT repository, number, title, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd, total_usd_complete, pr_url FROM ui_pr_cost
			WHERE observed_ms = 0${repo}${pr()} ORDER BY total_usd DESC, repository, number`,
	},
	prBenchmark: {
		title: "Lifetime PR measurements",
		description:
			"Session totals are shared equally over their PRs. Active time excludes timed waits. Wait kinds can overlap. CPU includes measured gated runs and unshared shell groups.",
		sources: ["ui_pr_benchmark"],
		sql: ({ repo, pr }) => `SELECT repository, number, title, risk_tier, risk_reason, review_outcome, sessions,
			input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, active_ms, wait_ms, unknown_ms, observed_cpu_ms,
			sessions_without_turns, sessions_without_waits, toJSONString(waits_by_kind_ms) AS waits_by_kind_ms, pr_url
			FROM ui_pr_benchmark WHERE observed_ms = 0${repo}${pr()} ORDER BY repository, number DESC`,
	},
	prReviews: {
		title: "PR review rounds",
		sources: ["ui_pr_review_rounds"],
		sql: ({
			repo,
			pr,
		}) => `SELECT repository, number, head, run, seat, harness, model, effort, round, score, findings, pr_url
			FROM ui_pr_review_rounds WHERE observed_ms = 0${repo}${pr()} ORDER BY repository, number DESC, head, run, seat, harness, session, round`,
	},
	escapes: {
		title: "Escaped bugs",
		chart: { x: "day", y: ["escaped_bugs"] },
		sources: ["ui_bugs"],
		description:
			"Bugs found in the window after their culprit landed, or whose culprit's landing is not on record.",
		sql: ({ window, repo, fill }) => `SELECT toDate(found_at) AS day, count() AS escaped_bugs FROM ui_bugs
			WHERE ${window}${repo} GROUP BY day ${fill("ui_bugs")}`,
	},
	culprits: {
		title: "Culprit rates",
		description:
			"Of PRs landed in the window, the share named by a breakage to date, grouped by observed writer model (implementing or iterating) and the landed head’s review tier. A PR can have several writers.",
		sources: ["ui_culprits"],
		sql: ({
			window,
			repo,
		}) => `SELECT repository, model, risk_tier, merged AS merged_prs, culprit_count AS culprits,
			100 * culprits / merged_prs AS culprit_pct FROM ui_culprits WHERE ${window}${repo}
			ORDER BY repository, model, risk_tier`,
	},
	finders: {
		title: "Finder attribution",
		sources: ["ui_bugs"],
		sql: ({
			window,
			repo,
		}) => `SELECT found AS finder, finder_reviewer AS reviewer, count() AS escaped_bugs FROM ui_bugs
			WHERE ${window}${repo} GROUP BY finder, reviewer ORDER BY escaped_bugs DESC, finder, reviewer`,
	},
	rework: {
		title: "Rework and reverts",
		description:
			"Landed fixes named by a breakage and landed PRs carrying a GitHub or git revert marker. A PR can be both.",
		chart: { x: "day", y: ["fixes", "reverts"] },
		sources: ["ui_merges"],
		sql: ({
			window,
			repo,
			fill,
		}) => `SELECT day, sum(fix_count) AS fixes, sum(revert_count) AS reverts FROM ui_merges
			WHERE ${window}${repo} GROUP BY day ${fill("ui_merges")}`,
	},
	bugs: {
		title: "Culprits and fixes",
		sources: ["ui_bugs"],
		description: "Select a PR to see the breakages attributed to it across its lifetime.",
		sql: ({
			window,
			repo,
			pr,
			number,
		}) => `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
			culprit_url, fix_url FROM ui_bugs WHERE ${number ? "days = 0" : window}${repo}${pr("culprit")}
			ORDER BY found_at DESC, repository, culprit, fix_repository, fix, incident`,
	},
	queue: {
		title: "Merge queue",
		description: "Daily landings and drops. Queue wait uses the recorded duration on transitions into testing.",
		chart: { x: "day", y: ["landed", "dropped"] },
		sources: ["ui_queue"],
		sql: ({ window, repositoryId, fill }) => `SELECT day, sumIf(events, state = 'landed') AS landed,
			sumIf(events, state = 'dropped') AS dropped,
			sumIf(duration_sum, state = 'testing') / nullIf(sumIf(durations, state = 'testing'), 0) AS mean_queue_ms
			FROM ui_queue WHERE ${window}${repositoryId} GROUP BY day ${fill("ui_queue")}`,
	},
	drops: {
		title: "Queue drops",
		sources: ["ui_queue"],
		// Rows group by repository ID, and unresolved (ID 0) rows by their name too; an ID posted under several names
		// shows its latest.
		sql: ({ window, repositoryId }) => `SELECT ${shown("shown")} AS repository, base, reason, drops FROM (
				SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, argMax(repository, (day, repository)) AS shown,
					base, reason, sum(events) AS drops FROM ui_queue WHERE ${window} AND state = 'dropped'${repositoryId}
				GROUP BY repository_id, unresolved, base, reason
			) ORDER BY drops DESC, repository, repository_id, unresolved, base, reason`,
	},
	benchmarks: {
		title: "Benchmark changes",
		description:
			"One- and seven-day windows show each run and its change from the previous sample. The 30-day window shows the daily median and the range from minimum to maximum.",
		chart: (days) => ({
			x: "at",
			y: [days === "30" ? "median" : "value"],
			group: ["repository", "branch", "job", "benchmark", "measure", "unit"],
			band: days === "30" ? ["maximum", "minimum"] : undefined,
		}),
		sources: ["ui_benchmarks"],
		sql: ({ days, window, repo }, includeRunKey) => `SELECT repository, branch, job, benchmark, measure, unit, at,
			${includeRunKey ? "run_id, attempt," : ""}
			${days === "30" ? "value AS median, minimum, maximum" : "value, change_pct"}
			FROM ui_benchmarks WHERE ${window}${repo}
			ORDER BY at DESC, repository, branch, job, benchmark, measure, unit, run_id, attempt`,
	},
	flakes: {
		title: "JUnit flake rates",
		description: "Flaky executions divided by non-skipped executions of the same test.",
		sources: ["ui_flakes"],
		sql: ({ window, repo }) => `SELECT repository, task, crate, suite, test, executions, flaky,
			100 * flaky / nullIf(executions, 0) AS flaky_pct FROM ui_flakes WHERE ${window}${repo}
			ORDER BY flaky_pct DESC NULLS LAST, executions DESC, repository, task, crate, suite, test`,
	},
	hosts: {
		title: "Host utilization and waits",
		description:
			"Hourly host utilization and waits. The 30-day window uses daily totals to calculate utilization and mean waits.",
		chart: { x: "hour", y: ["cpu_pct", "memory_pct"], group: ["host"] },
		sources: ["ui_host_overview"],
		sql: ({ window, host }) => `SELECT hour, host, cpu_pct, memory_pct, gate_queue_ms_per_run, admit_ms_per_wait
			FROM ui_host_overview WHERE ${window}${host} ORDER BY hour DESC, host`,
	},
	saturation: {
		title: "Host saturation",
		description:
			"Hourly CPU, peak RAM, PSI stalls, and disk headroom. Select a host for hardware, storage, and network details.",
		sources: ["ui_host_saturation"],
		sql: ({
			window,
			host,
		}) => `SELECT hour, host, person, cpu_pct, peak_load_per_core, peak_ram_pct, swap_peak_bytes, oom_kills,
			cpu_stall_pct, memory_stall_pct, io_stall_pct, disk_free_pct, queued_gates${
				host
					? `,
				os, arch, cpu_model, cores, memory_available_bytes, cpu_full_stall_pct, memory_full_stall_pct, io_full_stall_pct,
				disk_free_bytes, quest_tasks_bytes, nix_store_bytes, overlay_rx_bytes, overlay_tx_bytes,
				physical_rx_bytes, physical_tx_bytes, active_agents, active_gates`
					: ""
			}
			FROM ui_host_saturation WHERE ${window}${host} ORDER BY hour DESC, host`,
	},
	workloads: {
		title: "Host workload groups",
		sources: ["ui_host_workloads"],
		sql: ({ window, host }) => `SELECT hour, host, workload, host_cpu_share_pct, cpu_hours, peak_ram_bytes,
			io_read_bytes, io_write_bytes, cpu_stall_ms, memory_stall_ms, io_stall_ms
			FROM ui_host_workloads WHERE ${window}${host} ORDER BY hour DESC, host, cpu_hours DESC, workload`,
	},
	hostCommands: {
		title: "Gate compute by command",
		description: "Includes agent, CI, land, and manual runs. Failure CPU excludes cancellations.",
		sources: ["ui_host_commands"],
		sql: ({ window, host, repo }) => `SELECT host, context, repository, pulls, command, recipe, task, crate,
			runs, cpu_hours, peak_ram_bytes, io_read_bytes, io_write_bytes,
			cpu_stall_seconds, memory_stall_seconds, io_stall_seconds, failures, cancellations, failed_cpu_hours
			FROM ui_host_commands WHERE ${window}${host}${repo} ORDER BY cpu_hours DESC NULLS LAST, runs DESC, host, command`,
	},
	hostWaits: {
		title: "Gate queue and agent admission waits",
		sources: ["ui_host_waits"],
		sql: ({ window, host, repo }) => `SELECT host, context, repository, pulls, kind, command, recipe, task, crate,
			reason, waits, wait_seconds FROM ui_host_waits WHERE ${window}${host}${repo}
			ORDER BY wait_seconds DESC, host, kind, reason, command`,
	},
	shellCpu: {
		title: "Shell group CPU",
		description:
			"Overlapping calls share one CPU measurement. Ambiguous historical copies have a separate total that may count the same CPU more than once.",
		sources: ["ui_shell_cpu"],
		sql: ({ window, host }) => `SELECT host, attribution, groups, recorded_copies, cpu_hours FROM ui_shell_cpu
			WHERE ${window}${host} ORDER BY host, attribution`,
	},
	shellExits: {
		title: "Shell exit statuses by command",
		description: "Exit totals cover calls with a status reported by the harness and host metrics enabled.",
		sources: ["ui_shell_exits"],
		sql: ({ window, host, repositoryId }) => `SELECT host, ${shown()} AS repository, command, calls, measured_exits,
			nonzero_exits FROM (SELECT * FROM ui_shell_exits WHERE ${window}${host}${repositoryId})
			ORDER BY nonzero_exits DESC, calls DESC, host, command, repository`,
	},
	hostCacheEstimates: {
		title: "Estimated task CPU and wall savings",
		description:
			"Hits use the producing run’s recorded baseline when available. Diff skips use the previous 30 UTC days’ median for the same repository, OS, architecture, tier, and task or crate. Whole Cargo task estimates sum crate timings within each run.",
		sources: ["ui_host_cache_estimates"],
		sql: ({ window, host, repo }) => `SELECT host, repository, os, arch, task, crate, tier,
			outcome AS lookup_or_skip, provenance AS baseline, hits_or_skips, cpu_estimates, wall_estimates,
			estimated_cpu_hours, estimated_wall_seconds FROM ui_host_cache_estimates WHERE ${window}${host}${repo}
			ORDER BY estimated_cpu_hours DESC NULLS LAST, hits_or_skips DESC, host, task, lookup_or_skip, baseline`,
	},
	hostCacheCounts: {
		title: "Cache counters and downloaded bytes",
		description:
			"Raw counters from configured mbx and Nix caches, and paths and bytes downloaded from Nix substituters.",
		sources: ["ui_host_cache_counts"],
		sql: ({ window, host }) => `SELECT host, cache, nullIf(detail, '') AS substituter,
			counter, count, downloaded_bytes FROM ui_host_cache_counts WHERE ${window}${host}
			ORDER BY host, cache, substituter, counter`,
	},
	promptCache: {
		title: "Estimated prompt-cache savings",
		description:
			"Cached input tokens valued at the difference between standard cached and uncached API list prices for known models.",
		sources: ["ui_prompt_cache"],
		sql: ({
			window,
			host,
			repositoryId,
		}) => `SELECT host, ${shown()} AS repository, harness, model, cache_read_tokens, unpriced_cache_read_tokens,
			estimated_savings_usd, estimated_savings_usd_complete FROM (SELECT * FROM ui_prompt_cache WHERE ${window}${host}${repositoryId})
			ORDER BY cache_read_tokens DESC, host, repository, harness, model`,
	},
	caches: {
		title: "Cache savings",
		description:
			"Hits, misses and estimated time saved across all hosts, including cache-only reports. Totals are hourly, or daily for 30 days.",
		chart: { x: "hour", y: ["saved_seconds"], group: ["host", "cache"] },
		sources: ["ui_caches"],
		sql: ({ window }) => `SELECT hour, host, cache, hits, misses, saved_seconds FROM ui_caches
			WHERE ${window} ORDER BY hour DESC, host, cache`,
	},
	quota: {
		title: "GitHub quota headroom",
		description:
			"Lowest remaining share sampled per hour, or per day for 30 days, including hosts without a utilization report.",
		chart: { x: "hour", y: ["remaining_pct"], group: ["host", "person", "resource"] },
		sources: ["ui_quota"],
		sql: ({ window, host }) => `SELECT hour, host, person, resource, remaining_pct FROM ui_quota
			WHERE ${window}${host} ORDER BY hour DESC, host, person, resource`,
	},
	taskCacheRepos: {
		title: "Remote task cache by repository",
		description:
			"Counts each unit in a completed lookup. The all-lookups view groups unrecognized anonymous repository and task pairs under Unattributed. Estimated wall seconds saved come from the runs that produced the hits. The reporting window starts at the top of the hour.",
		sources: ["ui_task_cache"],
		sql: ({ window, repo, taskCacheScope }) => `SELECT repository, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved
			FROM ui_task_cache AS c WHERE ${window}${repo}${taskCacheScope} GROUP BY repository
			ORDER BY lookups DESC, repository`,
	},
	taskCacheTasks: {
		title: "Remote task cache by task",
		description:
			"Flags tasks seen in at least 20 requests with a per-unit hit rate below 10% among the selected lookups. Estimated wall seconds saved come from the producing runs.",
		sources: ["ui_task_cache"],
		sql: ({
			window,
			repo,
			taskCacheScope,
		}) => `SELECT repository, task, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved,
			if(repository != '${UNATTRIBUTED}' AND sum(c.requests) >= 20 AND hit_pct < 10, 'Low hit rate', '') AS status
			FROM ui_task_cache AS c WHERE ${window}${repo}${taskCacheScope} GROUP BY repository, task
			ORDER BY status DESC, lookups DESC, repository, task`,
	},
};

/** Every aggregate a panel reads. */
export const aggregates = [...new Set(Object.values(panels).flatMap((panel) => panel.sources))];

/** The chart for a panel's reporting window, shared by the HTML page and data route. */
export function chartFor(id: keyof typeof panels, days: string) {
	const chart = panels[id].chart;
	return typeof chart === "function" ? chart(days) : chart;
}

interface Read {
	sql: string;
	limit: number;
	chart?: Chart;
	/** Per-run continuations must still see this source marker. */
	marker?: number;
	next?: (last: unknown[], marker: number) => string;
}

/** Build a bounded table, series catalog, or selected-series read from the same filtered panel. */
export function panelRead(id: keyof typeof panels, params: URLSearchParams): Read {
	const panel = panels[id];
	const selection = filters(params);
	const chart = chartFor(id, selection.days);
	const mode = params.get("read") ?? "table";
	const runs = mode === "points" && id === "benchmarks" && selection.days !== "30";
	const source = panel.sql(selection, runs);
	if (mode === "table") return { sql: source, limit: 10_000, chart };
	if (!chart?.group || (mode !== "catalog" && mode !== "points")) throw new Error("Unsupported chart read");
	const group = chart.group;
	const cursor = params.get("cursor");
	const resume = cursor === null ? undefined : JSON.parse(cursor);
	const tuple = (value: unknown): value is (string | null)[] =>
		Array.isArray(value) &&
		value.length === group.length &&
		value.every((v) => v === null || typeof v === "string");
	if (mode === "catalog") {
		if (cursor !== null && !tuple(resume)) throw new Error("Invalid series cursor");
		const search = params.get("search");
		const conditions = [];
		if (search)
			conditions.push(
				"(" +
					group
						.map(
							(key) =>
								`positionCaseInsensitiveUTF8(ifNull(toString(${key}), 'Unknown'), ${literal(search)}) > 0`,
						)
						.join(" OR ") +
					")",
			);
		// Compare the same encoding on both sides, including NULL, empty strings, and multi-column series.
		// A catalog can continue at its last key after a refresh; only point pages are stitched into one snapshot.
		const order = (columns: string[]) => `toJSONString([${columns.join(", ")}])`;
		const key = order(group.map((column) => `toString(${column})`));
		if (resume)
			conditions.push(`${key} > ${order(resume.map((v: string | null) => (v === null ? "NULL" : literal(v))))}`);
		const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
		return {
			sql: `SELECT DISTINCT ${group.join(", ")} FROM (${source})${where} ORDER BY ${key}`,
			limit: 100,
			next: (row) => JSON.stringify(row),
		};
	}
	if (
		cursor !== null &&
		(!Array.isArray(resume) || resume.length !== 2 || !Number.isSafeInteger(resume[0]) || resume[0] <= 0)
	)
		throw new Error("Invalid refresh marker");
	const marker = resume?.[0] as number | undefined;
	const series = JSON.parse(params.get("series") ?? "null");
	if (!tuple(series)) throw new Error("Invalid chart series");
	const terms = group.map((key, i) => (series[i] === null ? `isNull(${key})` : `${key} = ${literal(series[i]!)}`));
	const order = runs ? [chart.x, "run_id", "attempt"] : [chart.x];
	if (resume) {
		const key = resume[1];
		if (
			!runs ||
			!Array.isArray(key) ||
			key.length !== 3 ||
			!Number.isSafeInteger(key[0]) ||
			typeof key[1] !== "string" ||
			!/^\d{1,20}$/.test(key[1]) ||
			BigInt(key[1]) > 0xffffffffffffffffn ||
			!Number.isInteger(key[2]) ||
			key[2] < 0 ||
			key[2] > 65535
		)
			throw new Error("Invalid run cursor");
		terms.push(`(at, run_id, attempt) > (fromUnixTimestamp64Milli(${key[0]}), toUInt64('${key[1]}'), ${key[2]})`);
	}
	// A UInt64 run ID can exceed JavaScript's exact integer range. Order it numerically and transport it as text.
	const columns = [
		chart.x,
		...(runs ? ["toString(run_id) AS run", "attempt"] : []),
		...chart.y,
		...(chart.band ?? []),
	];
	return {
		sql: `SELECT ${columns.join(", ")} FROM (${source}) WHERE ${terms.join(" AND ")} ORDER BY ${order.join(", ")}`,
		// All other selected series have at most one point per hour in a seven-day window, or one per UTC day.
		limit: 1000,
		marker,
		next: runs
			? ([at, run, attempt], stamp) =>
					JSON.stringify([stamp, [Date.parse(String(at).replace(" ", "T") + "Z"), run, attempt]])
			: undefined,
	};
}
