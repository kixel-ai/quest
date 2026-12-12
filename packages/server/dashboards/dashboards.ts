// The Quest dashboards Grafana provisions, each a focused view over the `ui_*` views.

import {
	type Dashboard,
	type Link,
	type Variable,
	bars,
	chart,
	customVariable,
	dashboard,
	queryVariable,
	row,
	stats,
	table,
	xy,
} from "./grafana";
import { MILESTONE_ORDER, shown } from "./queries";

/** Every dashboard UID's prefix, which marks the build's files as its own. */
export const UID_PREFIX = "quest-";
/** PR Detail's UID, which PR rows link to. */
export const PR_DETAIL = "quest-pr";

/** Cost & Routing's UID, whose cell rows link to the PRs behind them. */
const COST = "quest-cost";

/** Lists a routing cell's PRs in the PRs behind a cell table, for the selected repository. */
const cellPulls: Link = {
	title: "PRs behind this cell",
	url: `/d/${COST}?var-cell=\${__data.fields.cell}&\${repo:queryparam}`,
};

/** Bugs & Follow-ups' UID, which Quest build rows link to. */
const QUALITY = "quest-quality";

/** Opens a PR row's PR Detail dashboard. */
const prDetail: Link = {
	title: "PR Detail",
	url: `/d/${PR_DETAIL}?var-repo=\${__data.fields.repository}&var-pr=\${__data.fields.number}`,
};

const days = customVariable("days", "Window (days)", ["1", "7", "30"], { selected: "7" });

/** The repositories `sources` name, each a SELECT of one `repository` column, as `$repo`'s options. */
function repo(...sources: string[]): Variable {
	return queryVariable(
		"repo",
		"Repository",
		`SELECT repository FROM (${sources.join(" UNION DISTINCT ")}) ORDER BY repository`,
	);
}

/** The label an ID-keyed view's filter reads, as `$repo` lists it. */
const labels = (view: string) => `SELECT ${shown()} AS repository FROM ${view} WHERE days = 30`;

const host = queryVariable(
	"host",
	"Host",
	// Quota samples come from hosts with no utilization report too.
	"SELECT host FROM (SELECT host FROM ui_host_overview WHERE days = 30 UNION DISTINCT SELECT host FROM ui_quota WHERE days = 30) ORDER BY host",
);

const overview = dashboard({
	uid: "quest-overview",
	title: "Overview",
	description: "Cross-repository pulse, ingestion health, milestones, quests, quiet claims, and open PRs.",
	variables: [
		repo(
			"SELECT repository FROM ui_quests",
			"SELECT repository FROM ui_open_prs",
			"SELECT repository FROM ui_spend WHERE days = 30",
		),
		days,
		queryVariable(
			"milestone",
			"Milestone",
			`SELECT milestone FROM (SELECT DISTINCT milestone FROM ui_quests) ORDER BY ${MILESTONE_ORDER}`,
		),
		customVariable("state", "Quest state", ["ready", "claimed", "waiting", "blocked", "scheduled"], {
			all: true,
		}),
	],
	drafts: [
		stats("pulse", { w: 24, h: 4 }),
		stats("health", { w: 12, h: 4 }),
		stats("attribution", { w: 12, h: 4 }),
		table("ingestion", { w: 12, h: 9 }),
		table("coverage", { w: 12, h: 9 }),
		table("milestones", { w: 12, h: 9 }),
		chart("burndown", { w: 12, h: 9 }, { unit: "none" }),
		table("quests", { w: 24, h: 12 }, { title: { title: "Quest", url: "${__data.fields.quest_url}" } }),
		table("claims", { w: 12, h: 9 }),
		table("pulls", { w: 12, h: 9 }, { title: prDetail }),
	],
});

const cost = dashboard({
	uid: COST,
	title: "Cost & Routing",
	description:
		"Spend, the writer frontier, reviewer ROI, A/B cohorts, PR coverage, lifetime quest and PR cost, PR lifecycles, and Quest builds.",
	variables: [
		repo(
			"SELECT repository FROM ui_spend WHERE days = 30",
			"SELECT repository FROM v_pulls",
			"SELECT repository FROM ui_pr_cost",
		),
		days,
		customVariable("dimension", "Spend dimension", ["repository", "role", "harness", "model", "effort", "host"]),
		queryVariable(
			"cell",
			"Cell",
			`SELECT cell FROM (SELECT repository, cell FROM ui_writer_pulls UNION DISTINCT SELECT repository, cell FROM ui_reviewer_pulls
				UNION DISTINCT SELECT repository, cell FROM ui_experiment_pulls)
				WHERE $__conditionalAll(repository = \${repo:sqlstring}, $repo) GROUP BY cell ORDER BY cell`,
		),
	],
	drafts: [
		chart("spend", { w: 12, h: 9 }, { unit: "currencyUSD", bars: true, right: { incomplete_sessions: "none" } }),
		chart(
			"breakdown",
			{ w: 12, h: 9 },
			{ unit: "currencyUSD", bars: true, hidden: ["sessions", "incomplete_costs"] },
		),
		table("models", { w: 24, h: 10 }),
		row("Writer frontier"),
		xy(
			"writerEscapes",
			{ w: 12, h: 9 },
			{ unit: "percent", x: { field: "mean_usd", unit: "currencyUSD" }, hidden: ["prs"] },
		),
		xy(
			"writerFindings",
			{ w: 12, h: 9 },
			{ unit: "none", x: { field: "mean_usd", unit: "currencyUSD" }, hidden: ["prs"] },
		),
		table("writers", { w: 24, h: 10 }, { prs: cellPulls }),
		row("Reviewer ROI"),
		xy(
			"reviewerRoi",
			{ w: 8, h: 10 },
			{ unit: "none", x: { field: "per_pr_usd", unit: "currencyUSD" }, hidden: ["prs"] },
		),
		table("reviewers", { w: 16, h: 10 }, { prs: cellPulls }),
		row("A/B cohorts and coverage"),
		table("experiments", { w: 24, h: 8 }, { prs: cellPulls }),
		stats("prCoverageTotals", { w: 8, h: 8 }),
		table("prCoverage", { w: 16, h: 8 }),
		table("cellPulls", { w: 24, h: 10 }, { title: prDetail }),
		row("Lifetime cost and lifecycles"),
		table("questCost", { w: 12, h: 10 }),
		table("prCost", { w: 12, h: 10 }, { title: prDetail }),
		bars("lifecycleStages", { w: 12, h: 10 }, { unit: "ms", hidden: ["prs"] }),
		table(
			"rulesSpend",
			{ w: 12, h: 10 },
			{
				// The selected repository's comparison, not every repository's.
				rules_version: { title: "Bugs & Follow-ups", url: `/d/${QUALITY}?\${repo:queryparam}` },
			},
		),
		table("lifecycle", { w: 24, h: 10 }, { number: prDetail }),
	],
});

const quality = dashboard({
	uid: QUALITY,
	title: "Bugs & Follow-ups",
	description:
		"Escaped bugs, culprit rates, finders, rework, review rounds, escapes after tiebreaker dismissals, and Quest builds.",
	variables: [
		repo(
			"SELECT repository FROM ui_bugs WHERE days = 30",
			"SELECT repository FROM ui_merges WHERE days = 30",
			"SELECT repository FROM ui_pr_review_rounds",
		),
		days,
	],
	drafts: [
		chart("escapes", { w: 12, h: 8 }, { unit: "none", bars: true }),
		chart("rework", { w: 12, h: 8 }, { unit: "none", bars: true }),
		table("culprits", { w: 12, h: 8 }),
		table("finders", { w: 12, h: 8 }),
		table("bugs", { w: 24, h: 9 }),
		table("prReviews", { w: 24, h: 10 }, { number: prDetail }),
		table("dismissalEscapes", { w: 24, h: 9 }, { number: prDetail }),
		table("dismissalModels", { w: 24, h: 8 }),
		table("rulesDeltas", { w: 24, h: 9 }),
	],
});

const ci = dashboard({
	uid: "quest-ops-ci",
	title: "Ops: CI & Queue",
	description: "Live backlog, queue and build times, CI job resources, Nix rebuilds, stages, benchmarks and flakes.",
	variables: [
		repo(
			labels("ui_queue"),
			"SELECT repository FROM ui_queue_backlog",
			"SELECT repository FROM ui_ci_runs WHERE days = 30",
			"SELECT repository FROM ui_benchmarks WHERE days = 30",
			"SELECT repository FROM ui_flakes WHERE days = 30",
		),
		days,
	],
	drafts: [
		table("queueBacklog", { w: 24, h: 7 }),
		chart("queueWait", { w: 12, h: 9 }, { unit: "ms" }),
		chart("queueBuild", { w: 12, h: 9 }, { unit: "ms" }),
		chart("queue", { w: 12, h: 8 }, { unit: "none", bars: true }),
		table("drops", { w: 12, h: 8 }),
		table("ciRuns", { w: 24, h: 8 }),
		chart("ciWallTrend", { w: 24, h: 9 }, { unit: "ms" }),
		table("ciResources", { w: 24, h: 8 }),
		chart("ciResourceTrend", { w: 12, h: 9 }, { unit: "h", right: { peak_memory_bytes: "bytes" } }),
		chart("ciNixTrend", { w: 12, h: 9 }, { unit: "none" }),
		table("ciStages", { w: 24, h: 9 }),
		chart("benchmarkTrend", { w: 24, h: 9 }, { unit: "none" }),
		table("benchmarks", { w: 24, h: 10 }),
		table("flakes", { w: 24, h: 9 }),
	],
});

const hosts = dashboard({
	uid: "quest-ops-hosts",
	title: "Ops: Hosts & Waits",
	description: "Host utilization and saturation, workloads, gate compute and waits, and shell calls.",
	variables: [
		host,
		repo(
			"SELECT repository FROM ui_host_commands WHERE days = 30",
			"SELECT repository FROM ui_host_waits WHERE days = 30",
			labels("ui_shell_exits"),
		),
		days,
	],
	drafts: [
		chart("hosts", { w: 12, h: 8 }, { unit: "percent" }),
		chart("hostQueueWaits", { w: 12, h: 8 }, { unit: "ms" }),
		table("saturation", { w: 24, h: 9 }),
		table("workloads", { w: 24, h: 9 }),
		row("Gates"),
		table("hostCommands", { w: 24, h: 9 }),
		table("hostWaits", { w: 24, h: 9 }),
		row("Shells"),
		table("shellCpu", { w: 12, h: 8 }),
		table("shellExits", { w: 12, h: 8 }),
	],
});

const caches = dashboard({
	uid: "quest-ops-caches",
	title: "Ops: Caches & Quota",
	description: "GitHub quota headroom, the remote task cache, host caches, and prompt-cache savings.",
	variables: [
		host,
		repo(
			"SELECT repository FROM ui_task_cache WHERE days = 30",
			"SELECT repository FROM ui_host_cache_estimates WHERE days = 30",
			labels("ui_prompt_cache"),
		),
		days,
		customVariable("lookups", "Remote cache lookups", ["authenticated", "all"]),
	],
	drafts: [
		chart("quota", { w: 24, h: 8 }, { unit: "percent" }),
		table("taskCacheRepos", { w: 12, h: 9 }),
		table("taskCacheTasks", { w: 12, h: 9 }),
		table("hostCacheEstimates", { w: 24, h: 9 }),
		table("hostCacheCounts", { w: 12, h: 9 }),
		table("promptCache", { w: 12, h: 9 }),
	],
});

const pr = dashboard({
	uid: PR_DETAIL,
	title: "PR Detail",
	description: "One PR's lifetime spend, lifecycle, measurements, review rounds, disputes, and culprits and fixes.",
	variables: [
		// Every PR the App has seen or a session spent on, open or closed, under its repository's current name, as the
		// panels' views show it.
		queryVariable(
			"repo",
			"Repository",
			"SELECT repository FROM (SELECT repository FROM v_pulls UNION DISTINCT SELECT repository FROM ui_pr_cost) ORDER BY repository",
			false,
		),
		queryVariable(
			"pr",
			"PR",
			"SELECT number FROM (SELECT repository, number FROM v_pulls UNION DISTINCT SELECT repository, number FROM ui_pr_cost) WHERE repository = ${repo:sqlstring} ORDER BY number DESC",
			false,
		),
	],
	drafts: [
		table("prSpend", { w: 24, h: 4 }),
		bars("prLifecycle", { w: 24, h: 5 }, { unit: "ms", stacked: true }),
		table("prWaits", { w: 24, h: 4 }),
		table("prBenchmark", { w: 24, h: 5 }),
		table("prRounds", { w: 24, h: 9 }),
		table("prDisputes", { w: 24, h: 8 }),
		table("prBugs", { w: 24, h: 8 }),
	],
});

/** Every dashboard, in the order the link menu lists them. */
export const dashboards: Dashboard[] = [overview, cost, quality, ci, hosts, caches, pr];
