// Every panel runs the same SELECT it offers the reader for drill-down with quest query.
export const pages = {
	"/": { title: "Overview", panels: ["pulse", "milestones", "burndown", "quests", "claims", "pulls"] },
	"/routing": {
		title: "Cost & routing",
		panels: ["spend", "breakdown", "models", "reviewers", "questCost", "prCost"],
	},
	"/quality": { title: "Bugs & follow-ups", panels: ["escapes", "culprits", "finders", "rework", "bugs"] },
	"/ops": {
		title: "CI, queue & hosts",
		panels: ["queue", "drops", "benchmarks", "flakes", "hosts", "caches", "quota"],
	},
} as const;

/** Validated URL filters. Only the selected panel's query uses its applicable filters. */
export function filters(params: URLSearchParams) {
	const days = params.get("days") ?? "7";
	const dimension = params.get("dimension") ?? "repository";
	if (
		!["1", "7", "30"].includes(days) ||
		!["repository", "role", "harness", "model", "effort", "host"].includes(dimension)
	)
		throw new Error("Invalid reporting window or spend dimension");
	// Hex literals keep arbitrary repository and quest names literal in both ClickHouse and the shell command.
	const equals = (key: string, column: string) => {
		const value = params.get(key);
		return value ? ` AND ${column} = unhex('${Buffer.from(value).toString("hex")}')` : "";
	};
	return {
		days,
		dimension,
		since: `now() - INTERVAL ${days} DAY`,
		repo: equals("repo", "repository"),
		milestone: equals("milestone", "milestone"),
		state: equals("state", "state"),
	};
}

type Filters = ReturnType<typeof filters>;
interface Panel {
	title: string;
	description?: string;
	chart?: { x: string; y: string[]; group?: string[] };
	sql: (filters: Filters) => string;
}

const pr = (repo: string, number: string) => `concat('https://github.com/', ${repo}, '/pull/', toString(${number}))`;
const prUrl = pr("repository", "number");

export const panels: Record<(typeof pages)[keyof typeof pages]["panels"][number], Panel> = {
	pulse: {
		title: "Cross-repository pulse",
		description: "Activity in the selected window. Waiting items are the current entries on open PRs and quests.",
		sql: ({ since, repo }) => `SELECT
			(SELECT count() FROM pulls WHERE state = 'merged' AND merged_at >= ${since}${repo}) AS merged_prs,
			(SELECT sum(cost) FROM v_sessions WHERE start >= ${since}${repo}) AS spend_usd,
			(SELECT count() FROM breakages WHERE at >= ${since}${repo}) AS escaped_bugs,
			(SELECT sum(waiting) FROM v_open_prs WHERE 1${repo}) +
			(SELECT sum(length(waits)) FROM v_quests WHERE 1${repo}) AS open_waiting_items`,
	},
	milestones: {
		title: "Milestone progress",
		description: "Net progress from the open quest count seven days ago. A missing baseline has no percentage.",
		sql: ({
			repo,
			milestone,
		}) => `SELECT repository, milestone, quests AS open_quests, ready, claimed, blocked, waiting,
			quests_7d_ago, burned_7d, 100 * burned_7d / nullIf(quests_7d_ago, 0) AS progress_pct
			FROM v_milestones WHERE 1${repo}${milestone} ORDER BY repository, milestone`,
	},
	burndown: {
		title: "Milestone burndown",
		chart: { x: "day", y: ["open_quests"], group: ["repository", "milestone"] },
		sql: ({ since, repo, milestone }) => `SELECT day, repository, milestone, quests AS open_quests FROM v_burndown
			WHERE day >= toDate(${since})${repo}${milestone} ORDER BY repository, milestone, day DESC`,
	},
	quests: {
		title: "Quests",
		sql: ({
			repo,
			milestone,
			state,
		}) => `SELECT repository, milestone, title, state, size, url AS quest_url, claim_url
			FROM v_quests WHERE kind = 'quest'${repo}${milestone}${state} ORDER BY repository, milestone, path`,
	},
	claims: {
		title: "Quiet claims",
		description: "Open quest PRs, least recently updated first.",
		sql: ({ repo }) => `SELECT repository, title, quest, updated_at, url AS pr_url FROM v_open_prs
			WHERE notEmpty(quest)${repo} ORDER BY updated_at, repository, number`,
	},
	pulls: {
		title: "Open pull requests",
		sql: ({ repo }) => `SELECT repository, title, age_days, waiting, review_outcome, url AS pr_url FROM v_open_prs
			WHERE 1${repo} ORDER BY age_days DESC, repository, number`,
	},
	spend: {
		title: "Daily spend",
		description: "Attributed sessions name a quest or PR. Other sessions count toward unclaimed spend.",
		chart: { x: "day", y: ["attributed_usd", "unclaimed_usd"] },
		sql: ({ since, repo }) => `SELECT toDate(start) AS day,
			sumIf(cost, notEmpty(pulls) OR notEmpty(ifNull(quest, ''))) AS attributed_usd,
			sum(cost) - attributed_usd AS unclaimed_usd FROM v_sessions
			WHERE start >= ${since}${repo} GROUP BY day ORDER BY day`,
	},
	breakdown: {
		title: "Spend by dimension",
		chart: { x: "day", y: ["spend_usd"], group: ["series"] },
		sql: ({ since, repo, dimension }) => `SELECT toDate(start) AS day, ${dimension} AS series,
			count() AS sessions, sum(cost) AS spend_usd FROM v_sessions
			WHERE start >= ${since}${repo} GROUP BY day, series ORDER BY series, day DESC`,
	},
	models: {
		title: "Model quality and cost",
		description: "Lifetime across repositories. Escape rates use PRs that have had seven days to mature.",
		sql: () => `SELECT size, role, model, effort, sessions, cost AS spend_usd, reviewed_pulls,
			rounds_per_pull, first_round_findings_per_pull, merged_7d, escaped_7d, 100 * escaped_rate_7d AS escape_pct
			FROM v_model_cells ORDER BY spend_usd DESC, size, role, model, effort`,
	},
	reviewers: {
		title: "Reviewer returns by seat",
		description:
			"Lifetime. Each reviewer session's cost is split over its recorded rounds. Outcome rates use settled findings.",
		sql: ({ repo }) => `WITH by_round AS (
			SELECT repository, number, harness, session, round, count() AS settled,
				countIf(outcome = 'fixed') AS fixed, countIf(outcome = 'refuted') AS refuted
			FROM finding_outcomes GROUP BY repository, number, harness, session, round
		), rounds AS (
			SELECT *, count() OVER (PARTITION BY harness, session) AS session_rounds FROM review_rounds
		)
		SELECT s.size AS size, r.harness AS harness, r.model AS model, r.effort AS effort, r.seat AS seat, uniqExact((r.repository, r.number)) AS prs,
			sum(r.findings) AS findings, sum(o.fixed) AS fixed_findings,
			100 * sum(o.fixed) / nullIf(sum(o.settled), 0) AS fixed_pct,
			100 * sum(o.refuted) / nullIf(sum(o.settled), 0) AS refuted_pct,
			if(countIf(s.session = '') > 0, NULL, sum(s.cost / r.session_rounds)) AS spend_usd,
			spend_usd / prs AS usd_per_pr, spend_usd / nullIf(fixed_findings, 0) AS usd_per_fix
			FROM rounds AS r LEFT JOIN by_round AS o USING (repository, number, harness, session, round)
			LEFT JOIN v_sessions AS s ON s.harness = r.harness AND s.session = r.session
			WHERE 1${repo.replace(" AND repository", " AND r.repository")} GROUP BY size, harness, model, effort, seat
			ORDER BY size, harness, model, effort, seat`,
	},
	questCost: {
		title: "Lifetime cost per quest",
		sql: ({ repo }) => `SELECT repository, quest, sum(direct) AS spend_usd, sum(followup) AS fix_usd,
			spend_usd + fix_usd AS total_usd FROM (
				SELECT repository, quest, cost AS direct, fix_cost AS followup FROM v_pr_cost WHERE notEmpty(quest)
				UNION ALL SELECT repository, quest, cost, 0 FROM v_sessions WHERE empty(pulls) AND notEmpty(quest)
			) WHERE 1${repo} GROUP BY repository, quest ORDER BY total_usd DESC, repository, quest`,
	},
	prCost: {
		title: "Lifetime cost per PR",
		sql: ({ repo }) => `SELECT repository, number, title, quest, cost AS spend_usd, fix_cost AS fix_usd,
			total_cost AS total_usd, ${prUrl} AS pr_url FROM v_pr_cost WHERE 1${repo}
			ORDER BY total_usd DESC, repository, number`,
	},
	escapes: {
		title: "Escaped bugs",
		chart: { x: "day", y: ["escaped_bugs"] },
		sql: ({ since, repo }) => `SELECT toDate(at) AS day, count() AS escaped_bugs FROM breakages
			WHERE at >= ${since}${repo} GROUP BY day ORDER BY day`,
	},
	culprits: {
		title: "Culprit rates",
		description:
			"Of PRs merged in the window, the share named by a breakage to date, grouped by observed writer model and reviewed head tier. A PR can have several writers.",
		sql: ({ since, repo }) => `WITH writers AS (
				SELECT DISTINCT repository, number, model FROM v_session_pulls WHERE role = 'implementing' AND notEmpty(model)
			), tiers AS (
				SELECT repository, number, head, argMax(tier, ingested_at) AS tier FROM review_runs GROUP BY repository, number, head
			)
			SELECT p.repository AS repository, nullIf(w.model, '') AS model, nullIf(t.tier, '') AS risk_tier,
				count() AS merged_prs, countIf((p.repository, p.number) IN (SELECT repository, culprit FROM breakages)) AS culprits,
				100 * culprits / merged_prs AS culprit_pct
			FROM pulls AS p LEFT JOIN writers AS w ON w.repository = p.repository AND w.number = p.number
			LEFT JOIN tiers AS t ON t.repository = p.repository AND t.number = p.number AND t.head = p.head_sha
			WHERE p.state = 'merged' AND p.merged_at >= ${since}${repo.replace(" AND repository", " AND p.repository")}
			GROUP BY repository, model, risk_tier ORDER BY repository, model, risk_tier`,
	},
	finders: {
		title: "Finder attribution",
		sql: ({ since, repo }) => `SELECT found AS finder, reviewer, count() AS escaped_bugs FROM breakages
			WHERE at >= ${since}${repo} GROUP BY finder, reviewer ORDER BY escaped_bugs DESC, finder, reviewer`,
	},
	rework: {
		title: "Rework and reverts",
		description:
			"Merged fixes named by a breakage and merged PRs carrying a GitHub or git revert marker. A PR can be both.",
		chart: { x: "day", y: ["fixes", "reverts"] },
		sql: ({ since, repo }) => `SELECT toDate(merged_at) AS day,
			countIf((repository, number) IN (SELECT fix_repository, fix FROM breakages WHERE fix != 0)) AS fixes,
			countIf(match(body, '(?m)^Reverts [^[:space:]]+#[0-9]+[[:blank:]]*$|This reverts commit [0-9a-f]{40}')) AS reverts
			FROM pulls WHERE state = 'merged' AND merged_at >= ${since}${repo} GROUP BY day ORDER BY day`,
	},
	bugs: {
		title: "Culprits and fixes",
		sql: ({ since, repo }) => `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier,
			${pr("culprit_repository", "culprit")} AS culprit_url, ${pr("fix_repository", "fix")} AS fix_url
			FROM v_escaped_bugs WHERE found_at >= ${since}${repo.replace(" AND repository", " AND culprit_repository")}
			ORDER BY found_at DESC, culprit_repository, culprit, fix_repository, fix, incident`,
	},
	queue: {
		title: "Merge queue",
		description: "Daily landings and drops. Queue wait uses the recorded duration on transitions into testing.",
		chart: { x: "day", y: ["landed", "dropped"] },
		sql: ({ since, repo }) => `SELECT toDate(at) AS day, countIf(state = 'landed') AS landed,
			countIf(state = 'dropped') AS dropped, avgOrNullIf(duration_ms, state = 'testing') AS mean_queue_ms
			FROM queue_events WHERE at >= ${since}${repo} GROUP BY day ORDER BY day`,
	},
	drops: {
		title: "Queue drops",
		sql: ({ since, repo }) => `SELECT repository, base, reason, count() AS drops FROM queue_events
			WHERE state = 'dropped' AND at >= ${since}${repo} GROUP BY repository, base, reason ORDER BY drops DESC, repository, base, reason`,
	},
	benchmarks: {
		title: "Benchmark changes",
		description:
			"Change from the previous sample on the same branch and measure. Rising latency and falling throughput indicate regressions.",
		chart: { x: "at", y: ["value"], group: ["repository", "branch", "benchmark", "measure", "unit"] },
		sql: ({ since, repo }) => `SELECT repository, branch, benchmark, measure, unit, at, value,
			100 * (value - previous) / nullIf(abs(previous), 0) AS change_pct FROM (
				SELECT *, lagInFrame(toNullable(value)) OVER (PARTITION BY repository, branch, benchmark, measure, unit
					ORDER BY at, run_id, attempt ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS previous
				FROM benchmarks WHERE 1${repo}
			) WHERE at >= ${since} ORDER BY at DESC, repository, branch, benchmark, measure, unit, run_id, attempt`,
	},
	flakes: {
		title: "JUnit flake rates",
		description: "Flaky executions divided by non-skipped executions of the same test.",
		sql: ({
			since,
			repo,
		}) => `SELECT repository, task, crate, suite, test, countIf(status != 'skipped') AS executions,
			countIf(status = 'flaky') AS flaky, 100 * flaky / nullIf(executions, 0) AS flaky_pct
			FROM junit_results WHERE started_at >= ${since}${repo} GROUP BY repository, task, crate, suite, test
			ORDER BY flaky_pct DESC NULLS LAST, executions DESC, repository, task, crate, suite, test`,
	},
	hosts: {
		title: "Host utilization and waits",
		description: "Hourly samples across all hosts.",
		chart: { x: "hour", y: ["cpu_pct", "memory_pct"], group: ["host"] },
		sql: ({
			since,
		}) => `SELECT hour, host, 100 * cpu_utilization AS cpu_pct, 100 * memory_utilization AS memory_pct,
			gate_queue_ms_per_run, admit_wait_ms / nullIf(admit_waits, 0) AS admit_ms_per_wait FROM v_host_health WHERE hour >= ${since} ORDER BY hour DESC, host`,
	},
	caches: {
		title: "Cache savings",
		description: "Hourly hits, misses and estimated time saved across all hosts, including cache-only reports.",
		chart: { x: "hour", y: ["saved_seconds"], group: ["host", "cache"] },
		sql: ({ since }) => `SELECT hour, host, cache, hits, misses, saved_ms / 1000 AS saved_seconds
			FROM cache_savings WHERE hour >= ${since} ORDER BY hour DESC, host, cache`,
	},
	quota: {
		title: "GitHub quota headroom",
		description: "Lowest remaining share sampled per hour, including hosts without a utilization report.",
		chart: { x: "hour", y: ["remaining_pct"], group: ["host", "person", "resource"] },
		sql: ({
			since,
		}) => `SELECT toStartOfHour(at) AS hour, host, person, resource, min(100 * (1 - used / nullIf(limit, 0))) AS remaining_pct
			FROM quota_samples WHERE at >= ${since} GROUP BY hour, host, person, resource ORDER BY hour DESC, host, person, resource`,
	},
};
