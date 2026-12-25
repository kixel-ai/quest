import * as outcomes from "../outcomes";
import { byTime, DAYS, FILL, type Query, REPO, WINDOW } from "./shared";

export const spend = {
	spend: {
		title: "Daily spend",
		description:
			"Attributed sessions name a quest or PR. Other sessions count toward unclaimed spend. A day with incomplete sessions is a lower bound.",
		sql: `SELECT day, sum(attributed_spend) AS attributed_usd,
			sum(spend) - attributed_usd AS unclaimed_usd, sum(incomplete_count) AS incomplete_sessions,
			sumMap(incomplete_reasons) AS incomplete_reasons
			FROM ui_spend WHERE ${WINDOW} AND ${REPO} GROUP BY day ${FILL}`,
	},
	breakdown: {
		title: "Spend by dimension",
		description:
			"Model and effort spend follow each session's recorded per-model costs. Cost they leave unexplained has no model. Size is a session's routed size (a reviewer's review level), else its quest's size when it started, else its only PR's size.",
		sql: byTime(
			`SELECT day, multiIf({dimension:String} = 'repository', repository, {dimension:String} = 'role', role,
				{dimension:String} = 'size', size, {dimension:String} = 'harness', harness, {dimension:String} = 'model', model,
				{dimension:String} = 'effort', effort, host) AS series,
			uniqExactMerge(sessions_state) AS sessions, sum(spend) AS spend_usd,
			sum(if({dimension:String} IN ('model', 'effort'), incomplete_parts, incomplete_count)) AS incomplete_costs
			FROM ui_spend WHERE ${WINDOW} AND ${REPO} AND throwIf({dimension:String} NOT IN
				('repository', 'role', 'size', 'harness', 'model', 'effort', 'host'), 'Unknown spend dimension') = 0
			GROUP BY day, series ORDER BY series, day WITH FILL`,
			"day, series",
		),
	},
	wasted: {
		title: "Closed-unmerged wasted spend",
		description:
			"UTC calendar days by close or landing. Lifetime session costs split across PRs. All models counts distinct PRs including those without sessions. Missing prices make totals lower bounds.",
		sql: outcomes.wasted(DAYS, REPO),
	},
	questCost: {
		title: "Lifetime cost per quest",
		sql: `SELECT repository, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd, total_usd_complete
			FROM ui_quest_cost WHERE ${REPO} ORDER BY total_usd DESC, repository, quest`,
	},
	prCost: {
		title: "Lifetime cost per PR",
		sql: `SELECT repository, number, title, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd,
			total_usd_complete, pr_url FROM ui_pr_cost WHERE ${REPO} ORDER BY total_usd DESC, repository, number`,
	},
} satisfies Record<string, Query>;
