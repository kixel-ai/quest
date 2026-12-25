import { byTime, type Query, REPO, WINDOW } from "./shared";

const MILESTONE = "({milestone:String} = '' OR milestone = {milestone:String})";
const STATE = "({state:String} = '' OR state = {state:String})";

/**
 * The key ordering milestones as `comparePaths` does: each run of digits zero-padded so it compares by value, `m10`
 * after `m9`, then the raw name.
 */
export const MILESTONE_ORDER = `arrayStringConcat(arrayMap(t -> if(match(t, '^[0-9]'), leftPad(t, 20, '0'), t),
	extractAll(milestone, '[0-9]+|[^0-9]+'))), milestone`;

export const quests = {
	milestones: {
		title: "Milestone progress",
		description: "Net progress from the open quest count seven days ago. A missing baseline has no percentage.",
		sql: `SELECT repository, milestone, open_quests, ready, claimed, blocked, waiting,
			quests_7d_ago, burned_7d, progress_pct FROM ui_milestones WHERE ${REPO} AND ${MILESTONE}
			ORDER BY repository, ${MILESTONE_ORDER}`,
	},
	burndown: {
		title: "Milestone burndown",
		sql: byTime(
			`SELECT day, repository, milestone, open_quests FROM ui_burndown WHERE ${WINDOW} AND ${REPO} AND ${MILESTONE}`,
			`day, repository, ${MILESTONE_ORDER}`,
		),
	},
	quests: {
		title: "Quests",
		sql: `SELECT repository, milestone, title, state, size, quest_url, claim_url
			FROM ui_quests WHERE kind = 'quest' AND ${REPO} AND ${MILESTONE} AND ${STATE}
			ORDER BY repository, ${MILESTONE_ORDER}, path`,
	},
	claims: {
		title: "Quiet claims",
		description:
			"Open quest PRs, least recently updated first, after claimed quests with no open PR (a branch alone, or a closed PR's).",
		sql: `SELECT repository, title, quest, updated_at, claim_url FROM (
				SELECT repository, number, title, assumeNotNull(quest) AS quest, toNullable(updated_at) AS updated_at,
					pr_url AS claim_url FROM ui_open_prs WHERE notEmpty(quest)
				UNION ALL SELECT repository, 0, title, path, NULL, claim_url FROM ui_quests
					WHERE claimed AND (repository, path) NOT IN (SELECT repository, quest FROM ui_open_prs WHERE notEmpty(quest))
			) WHERE ${REPO} ORDER BY updated_at NULLS FIRST, repository, number, quest`,
	},
	pulls: {
		title: "Open pull requests",
		sql: `SELECT repository, number, title, dateDiff('second', opened_at, now64(3)) / 86400 AS age_days, waiting,
			review_outcome, pr_url FROM ui_open_prs WHERE ${REPO} ORDER BY age_days DESC, repository, number`,
	},
} satisfies Record<string, Query>;
