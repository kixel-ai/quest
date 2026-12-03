import { UNATTRIBUTED } from "../task-cache";

// Every panel reads the refreshed `ui_*` aggregates with the same SELECT it offers the
// reader for drill-down with quest query, and reports the oldest observation time among its sources.
export const pages = {
	"/": { title: "Overview", panels: ["pulse", "milestones", "burndown", "quests", "claims", "pulls"] },
	"/routing": {
		title: "Cost & routing",
		panels: ["spend", "breakdown", "models", "reviewers", "questCost", "prCost"],
	},
	"/quality": { title: "Bugs & follow-ups", panels: ["escapes", "culprits", "finders", "rework", "bugs"] },
	"/ops": {
		title: "CI, queue & hosts",
		panels: [
			"queue",
			"drops",
			"benchmarks",
			"flakes",
			"hosts",
			"caches",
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
	const lookups = params.get("lookups") ?? cacheLookupScopes[0];
	if (
		!["1", "7", "30"].includes(days) ||
		!["repository", "role", "harness", "model", "effort", "host"].includes(dimension)
	)
		throw new Error("Invalid reporting window or spend dimension");
	if (lookups !== "authenticated" && lookups !== "all") throw new Error("Invalid remote cache lookup filter");
	// Hex literals keep arbitrary repository and quest names literal in both ClickHouse and the shell command.
	const equals = (key: string, column: string) => {
		const value = params.get(key);
		return value ? ` AND ${column} = ${literal(value)}` : "";
	};
	return {
		days,
		dimension,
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
		milestone: equals("milestone", "milestone"),
		state: equals("state", "state"),
	};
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

export const panels: Record<(typeof pages)[keyof typeof pages]["panels"][number], Panel> = {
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
			quests_7d_ago, burned_7d, progress_pct FROM ui_milestones WHERE observed_ms = 0${repo}${milestone} ORDER BY repository, milestone`,
	},
	burndown: {
		title: "Milestone burndown",
		chart: { x: "day", y: ["open_quests"], group: ["repository", "milestone"] },
		sources: ["ui_burndown"],
		sql: ({ window, repo, milestone }) => `SELECT day, repository, milestone, open_quests FROM ui_burndown
			WHERE ${window}${repo}${milestone} ORDER BY repository, milestone, day DESC`,
	},
	quests: {
		title: "Quests",
		sources: ["ui_quests"],
		sql: ({ repo, milestone, state }) => `SELECT repository, milestone, title, state, size, quest_url, claim_url
			FROM ui_quests WHERE kind = 'quest'${repo}${milestone}${state} ORDER BY repository, milestone, path`,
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
		}) => `SELECT repository, title, dateDiff('second', opened_at, now64(3)) / 86400 AS age_days, waiting,
			review_outcome, pr_url FROM ui_open_prs WHERE observed_ms = 0${repo} ORDER BY age_days DESC, repository, number`,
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
		}) => `SELECT repository, number, title, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd, total_usd_complete, pr_url FROM ui_pr_cost
			WHERE observed_ms = 0${repo} ORDER BY total_usd DESC, repository, number`,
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
		sql: ({ window, repo }) => `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
			culprit_url, fix_url FROM ui_bugs WHERE ${window}${repo}
			ORDER BY found_at DESC, repository, culprit, fix_repository, fix, incident`,
	},
	queue: {
		title: "Merge queue",
		description: "Daily landings and drops. Queue wait uses the recorded duration on transitions into testing.",
		chart: { x: "day", y: ["landed", "dropped"] },
		sources: ["ui_queue"],
		sql: ({ window, repo, fill }) => `SELECT day, sumIf(events, state = 'landed') AS landed,
			sumIf(events, state = 'dropped') AS dropped,
			sumIf(duration_sum, state = 'testing') / nullIf(sumIf(durations, state = 'testing'), 0) AS mean_queue_ms
			FROM ui_queue WHERE ${window}${repo} GROUP BY day ${fill("ui_queue")}`,
	},
	drops: {
		title: "Queue drops",
		sources: ["ui_queue"],
		sql: ({ window, repo }) => `SELECT repository, base, reason, sum(events) AS drops FROM ui_queue
			WHERE ${window} AND state = 'dropped'${repo} GROUP BY repository, base, reason
			ORDER BY drops DESC, repository, base, reason`,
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
		sources: ["ui_hosts"],
		sql: ({ window }) => `SELECT hour, host, cpu_pct, memory_pct, gate_queue_ms_per_run, admit_ms_per_wait
			FROM ui_hosts WHERE ${window} ORDER BY hour DESC, host`,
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
		sql: ({ window }) => `SELECT hour, host, person, resource, remaining_pct FROM ui_quota
			WHERE ${window} ORDER BY hour DESC, host, person, resource`,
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
