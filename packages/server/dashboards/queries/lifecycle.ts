import { DAYS, type Query, REPO } from "./shared";

export const lifecycle = {
	lifecycleStages: {
		title: "PR lifecycle stages",
		description:
			"Median and 90th percentile of each stage over PRs merged in the window, counting only PRs where it was observed. Stages after total overlap the sequential ones.",
		sql: `SELECT stage, count(ms) AS prs, quantileExact(0.5)(ms) AS median_ms, quantileExact(0.9)(ms) AS p90_ms
			FROM ui_pr_lifecycle
			ARRAY JOIN ['claim', 'implement', 'review', 'post-review', 'merge queue', 'total', 'review active', 'review sessions', 'review gap',
				'iterating', 'decision wait',
				'person wait', 'agent queue wait'] AS stage,
				[claim_ms, implement_ms, review_ms, post_review_ms, queue_ms, total_ms, review_active_ms, review_session_ms,
				review_gap_ms, iterate_ms, decision_wait_ms,
				person_wait_ms, queue_wait_ms] AS ms, range(1, 14) AS i
			WHERE merged_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}
			GROUP BY i, stage ORDER BY i`,
	},
	lifecycle: {
		title: "Lifecycle per merged PR",
		description: "PRs merged in the window, slowest first.",
		sql: `SELECT repository, number, title, total_ms, claim_ms, implement_ms, review_ms, review_active_ms,
			review_session_ms, review_gap_ms, post_review_ms, queue_ms, iterate_ms, decision_wait_ms, person_wait_ms, queue_wait_ms
			FROM ui_pr_lifecycle WHERE merged_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}
			ORDER BY total_ms DESC NULLS LAST, repository, number`,
	},
} satisfies Record<string, Query>;
