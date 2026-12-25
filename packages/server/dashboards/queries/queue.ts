import { FILL, type Query, REPO_ID, shown, WINDOW } from "./shared";

const queueDurations = (kind: "wait" | "build") => `SELECT hour, ${shown()} AS queue, base,
	p50_${kind}_ms, p95_${kind}_ms, max_${kind}_ms FROM ui_queue_timings
	WHERE ${WINDOW} AND ${REPO_ID} AND max_${kind}_ms IS NOT NULL ORDER BY hour, queue, base`;

export const queue = {
	queue: {
		title: "Daily landings and drops",
		sql: `SELECT day, sum(landed) AS landed, sum(dropped) AS dropped
			FROM ui_queue_timings WHERE ${WINDOW} AND ${REPO_ID} GROUP BY day ${FILL}`,
	},
	queueWait: {
		title: "Queue wait",
		description: "Time from queued to testing or dropped, grouped by repository and base.",
		sql: queueDurations("wait"),
	},
	queueBuild: {
		title: "Queue build",
		description: "Time from testing to landed or dropped. Only observed transitions count.",
		sql: queueDurations("build"),
	},
	queueBacklog: {
		title: "Live queue backlog",
		description: "Latest poll of eligible PRs per base. PRs awaiting approval are excluded. Polls expire after a week.",
		sql: `SELECT repository, base, depth, queued, testing, oldest_wait_ms, longest_build_ms, at AS refreshed_at
			FROM ui_queue_backlog WHERE ${REPO_ID} ORDER BY depth DESC, oldest_wait_ms DESC, repository, base`,
	},
	drops: {
		title: "Queue drops",
		// Rows group by repository ID, and unresolved (ID 0) rows by their name too; an ID posted under several names
		// shows its latest.
		sql: `SELECT ${shown("shown")} AS repository, base, reason, drops FROM (
				SELECT repository_id, if(repository_id = 0, repository, '') AS unresolved, argMax(repository, (day, repository)) AS shown,
					base, reason, sum(events) AS drops FROM ui_queue WHERE ${WINDOW} AND state = 'dropped' AND ${REPO_ID}
				GROUP BY repository_id, unresolved, base, reason
			) ORDER BY drops DESC, repository, repository_id, unresolved, base, reason`,
	},
} satisfies Record<string, Query>;
