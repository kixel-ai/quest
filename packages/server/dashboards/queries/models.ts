import * as routing from "../routing";
import { DAYS, type Query, REPO } from "./shared";

export const models = {
	models: {
		title: "Model quality and cost",
		description:
			"Lifetime across repositories. Escape rates use PRs that have had seven days to mature; sub_spend_usd estimates $200/mo subscription-effective spend.",
		sql: `SELECT size, role, model, effort, sessions, spend_usd, sub_spend_usd, spend_usd_complete, reviewed_pulls, rounds_per_pull,
			first_round_findings_per_pull, merged_7d, escaped_7d, escape_pct
			FROM ui_models ORDER BY sub_spend_usd DESC NULLS LAST, spend_usd DESC, size, role, model, effort`,
	},
	writers: {
		title: "Writer frontier",
		description: `Lifetime, by the writer that ran each PR (the model with the most implementing spend, using iterates only if no implementation was recorded). Cost is API list price per merged PR with its later fixes, with a 95% normal interval and median; rates carry 95% Wilson intervals. Escape rates count only PRs landed at least 7 or 28 days ago. Fall-throughs are PRs any writing session passed over a routed entry on. First-round findings take each seat's first review. Thin cells have under ${routing.THIN} PRs; cellPulls lists a cell's PRs.`,
		sql: routing.writers(REPO),
	},
	reviewers: {
		title: "Reviewer ROI",
		description: `Lifetime, by the model and effort that ran each seat and the PR's quest size. Spend splits each reviewing session, its sub-agents included, over its rounds; sub_*_usd estimates $200/mo subscription-effective spend. Fixed and refuted rates are of settled findings (fixed, refuted or deferred); superseded and still-open findings count apart. Wrong approach counts PRs it scored 0 to 3; unique catches are fixed findings no other seat raised within 3 lines on a head both reviewed, per PR another seat also reviewed (shared_prs); findings leave out copies carried into later rounds; missed bugs are escaped bugs later found in its PRs. Thin cells have under ${routing.THIN} PRs.`,
		sql: routing.reviewers(REPO),
	},
	experiments: {
		title: "A/B experiments",
		description: `Lifetime by assigned arm, ended experiments included. Writers include follow-up fixes and reviewers aggregate seats per PR. Subscription estimates use $200/mo plans. Target PRs are the mature merged PRs each arm needs, sized pairwise by share against control, to tell its control arm's 10% 7-day escape rate from 15% at 5% significance and 80% power. The ETA is when the target-th merged PR matures at the arm's merge rate over the last 14 days, or since the A/B started, and null once it ended. Unknown counts size-matched quest writes or reviewed PRs first worked on in that window without a recorded draw while the A/B runs. Deliberately excluded starts and reviews stay out of that count.`,
		sql: routing.experiments(REPO),
	},
	prCoverage: {
		title: "Merged PR coverage by host",
		description:
			"PRs landed in the window by each host that uploaded a session on them, and those no session names. A PR several hosts worked on counts under each; incomplete PRs have spend that is only a lower bound.",
		sql: routing.coverage(REPO, DAYS),
	},
	cellPulls: {
		title: "PRs behind a cell",
		description:
			"The PRs behind a writer, reviewer or A/B cell (as writer:M:claude:claude-opus-5-5:high), newest landing first. Spend covers lifetime cost for writers, seat cost for reviewers, and all seats for review experiments.",
		sql: routing.cellPulls(REPO, "{cell:String}"),
	},
	rulesSpend: {
		title: "Spend per PR by Quest build",
		description: "Lifetime, by each session's Quest build (rules_version), newest first.",
		sql: `SELECT rules_version, min(first_seen) AS first_used, sum(spent_prs) AS prs, sum(spend_usd) AS total_usd,
			total_usd / nullIf(prs, 0) AS per_pr_usd, (sum(incomplete_sessions) = 0)::Bool AS total_usd_complete,
			total_usd_complete AS per_pr_usd_complete
			FROM ui_rules_deltas WHERE ${REPO} GROUP BY rules_version ORDER BY first_used DESC NULLS LAST, rules_version`,
	},
	rulesDeltas: {
		title: "Comparison across Quest builds (rules_version)",
		description:
			"Lifetime, newest build first. A landed PR counts under its latest writing session's build, review rounds and finding outcomes under their run's, and spend under each session's. Escape rates use PRs landed at least seven days ago.",
		sql: `SELECT rules_version, min(first_seen) AS first_used, sum(merged_prs) AS merged, sum(mature_prs) AS merged_7d,
			sum(escaped_prs) AS escaped_7d, 100 * escaped_7d / nullIf(merged_7d, 0) AS escape_pct,
			sum(reviewed_prs) AS reviewed, sum(rounds) / nullIf(reviewed, 0) AS rounds_per_pr, sum(settled) AS settled_findings,
			100 * sum(refuted) / nullIf(settled_findings, 0) AS refuted_pct,
			sum(spend_usd) / nullIf(sum(spent_prs), 0) AS spend_per_pr_usd,
			(sum(incomplete_sessions) = 0)::Bool AS spend_per_pr_usd_complete
			FROM ui_rules_deltas WHERE ${REPO} GROUP BY rules_version ORDER BY first_used DESC NULLS LAST, rules_version`,
	},
} satisfies Record<string, Query>;
