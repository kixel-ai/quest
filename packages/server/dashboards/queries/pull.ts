import type { Query } from "./shared";

const PR = "repository = {repo:String} AND number = toUInt32OrZero({pr:String})";

export const pull = {
	prSpend: {
		title: "Lifetime cost",
		sql: `SELECT spend_usd, fix_usd, total_usd, spend_usd_complete, fix_usd_complete, total_usd_complete, quest, pr_url
			FROM ui_pr_cost WHERE ${PR}`,
	},
	prBenchmark: {
		title: "Lifetime measurements",
		description:
			"Session totals are shared equally over their PRs. Active time excludes timed waits, and idle time falls between turns, both only from an older quest that sent turns. Wait kinds can overlap. CPU includes measured gated runs and unshared shell groups.",
		sql: `SELECT repository, number, title, risk_tier, risk_reason, review_outcome, sessions,
			input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, active_ms, wait_ms, idle_ms, unknown_ms, observed_cpu_ms,
			sessions_without_turns, sessions_without_waits, toJSONString(waits_by_kind_ms) AS waits_by_kind_ms, pr_url
			FROM ui_pr_benchmark WHERE ${PR}`,
	},
	prRounds: {
		title: "Review rounds",
		sql: `SELECT head, run, seat, harness, model, effort, round, score, findings
			FROM ui_pr_review_rounds WHERE ${PR} ORDER BY head, run, seat, harness, session, round`,
	},
	prDisputes: {
		title: "Review disputes",
		description:
			"Each review run's disputes as sent: findings the writer or a peer seat refuted, and any tiebreaker ruling.",
		sql: `SELECT head, run, tier, outcome, disputes FROM ui_pr_disputes WHERE ${PR} ORDER BY ingested_at DESC, head, run`,
	},
	prLifecycle: {
		title: "Lifecycle waterfall",
		description:
			"Sequential stages from the first implementing session to the merge: claim to opening, opening to the first review, the reviewer seats' span, review to the merge queue (iteration and decisions), and the queue. An unobserved stage is missing.",
		sql: `SELECT concat('#', toString(number)) AS pr, title, claim_ms, implement_ms, review_ms, review_active_ms,
			review_session_ms, review_gap_ms, post_review_ms, queue_ms
			FROM ui_pr_lifecycle WHERE ${PR}`,
	},
	prTimeline: {
		title: "PR timeline",
		description:
			"UTC events by start time. Review outcomes use reviewer session times. CI requires an explicit PR number.",
		sql: `SELECT kind, at, end_at, duration_ms, actor, status, detail FROM ui_pr_timeline WHERE ${PR}
			ORDER BY at, kind, end_at, actor, status, detail, duration_ms`,
	},
	prWaits: {
		title: "Lifecycle instants and overlapping waits",
		description:
			"Iteration, decision answer waits, and agents' person and merge-queue waits overlap the stages and each other.",
		sql: `SELECT claimed_at, opened_at, review_started_at, review_ended_at, queued_at, merged_at, total_ms,
			review_ms, review_active_ms, review_session_ms, review_gap_ms, iterate_ms,
			decision_wait_ms, person_wait_ms, queue_wait_ms FROM ui_pr_lifecycle WHERE ${PR}`,
	},
	prBugs: {
		title: "PR culprits and fixes",
		description: "Breakages this PR caused or fixed, across its lifetime.",
		sql: `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier, culprit_url, fix_url
			FROM ui_bugs WHERE days = 0 AND (
				(repository = {repo:String} AND culprit = toUInt32OrZero({pr:String}))
				OR (fix_repository = {repo:String} AND fix = toUInt32OrZero({pr:String})))
			ORDER BY found_at DESC, repository, culprit, fix_repository, fix, incident`,
	},
} satisfies Record<string, Query>;
