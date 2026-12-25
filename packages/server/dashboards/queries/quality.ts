import * as outcomes from "../outcomes";
import { DAYS, FILL, type Query, REPO, WINDOW } from "./shared";

export const quality = {
	merges: {
		title: "Merge modes and Ask first exclusions",
		description:
			"Landed PRs by explicit pick. Unknown means no matching pick. Reasons overlap. Escape rates include only PRs at least seven days old.",
		sql: outcomes.merges(DAYS, REPO),
	},
	decisions: {
		title: "Weekly decision convergence",
		description:
			"UTC calendar days. Agreement, alternate and override divide by answered prompts. All categories includes unasked choices in the share of all decisions.",
		sql: outcomes.decisions(DAYS, REPO),
	},
	prReviews: {
		title: "PR review rounds",
		sql: `SELECT repository, number, head, run, seat, harness, model, effort, round, score, findings, pr_url
			FROM ui_pr_review_rounds WHERE ${REPO} ORDER BY repository, number DESC, head, run, seat, harness, session, round`,
	},
	escapes: {
		title: "Escaped bugs",
		description: "Bugs found in the window after their culprit landed, or whose culprit's landing is not on record.",
		sql: `SELECT toDate(found_at) AS day, count() AS escaped_bugs FROM ui_bugs
			WHERE ${WINDOW} AND ${REPO} GROUP BY day ${FILL}`,
	},
	culprits: {
		title: "Culprit rates",
		description:
			"Of PRs landed in the window, the share named by a breakage to date, grouped by observed writer model (implementing or iterating) and the tier of the passing or accepted review on the queue-tested or landed head (none when neither passed). A PR can have several writers.",
		sql: `SELECT repository, model, risk_tier, merged AS merged_prs, culprit_count AS culprits,
			100 * culprits / merged_prs AS culprit_pct FROM ui_culprits WHERE ${WINDOW} AND ${REPO}
			ORDER BY repository, model, risk_tier`,
	},
	finders: {
		title: "Finder attribution",
		sql: `SELECT found AS finder, finder_reviewer AS reviewer, count() AS escaped_bugs FROM ui_bugs
			WHERE ${WINDOW} AND ${REPO} GROUP BY finder, reviewer ORDER BY escaped_bugs DESC, finder, reviewer`,
	},
	rework: {
		title: "Rework and reverts",
		description:
			"Landed fixes named by a breakage and landed PRs carrying a GitHub or git revert marker. A PR can be both.",
		sql: `SELECT day, sum(fix_count) AS fixes, sum(revert_count) AS reverts FROM ui_merges
			WHERE ${WINDOW} AND ${REPO} GROUP BY day ${FILL}`,
	},
	bugs: {
		title: "Culprits and fixes",
		description: "Escaped bugs found in the selected window.",
		sql: `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier, culprit_url, fix_url
			FROM ui_bugs WHERE ${WINDOW} AND ${REPO}
			ORDER BY found_at DESC, repository, culprit, fix_repository, fix, incident`,
	},
	dismissalEscapes: {
		title: "PR escapes after a dismissal",
		description:
			"Lifetime. Each finding a tiebreaker closed by dismissal beside each bug later found in that PR. A breakage names its culprit PR, not a finding, so each row is a candidate to inspect, not a proven false dismissal.",
		sql: `SELECT found_at, repository, number, seat, raising_model, peer_model, tiebreaker_model, path, title, found,
			finder_reviewer, escaped_7d, pr_url, fix_url FROM ui_tiebreaker_escapes WHERE found_at IS NOT NULL AND ${REPO}
			ORDER BY found_at DESC, repository, number, round_id, finding`,
	},
	dismissalModels: {
		title: "PR escapes after a dismissal by seat and model",
		description:
			"Lifetime. Of PRs where a tiebreaker closed a finding by dismissal, those landed at least seven days ago and those with a bug found within seven days of landing.",
		sql: `SELECT seat, peer_model, tiebreaker_model, uniqExact(repository, number, head, run, round_id, finding) AS dismissals,
			uniqExact(repository, number) AS prs, uniqExactIf((repository, number), mature) AS mature_prs,
			uniqExactIf((repository, number), escaped_7d) AS escaped_prs, 100 * escaped_prs / nullIf(mature_prs, 0) AS escape_pct
			FROM ui_tiebreaker_escapes WHERE ${REPO} GROUP BY seat, peer_model, tiebreaker_model
			ORDER BY dismissals DESC, seat, peer_model, tiebreaker_model`,
	},
} satisfies Record<string, Query>;
