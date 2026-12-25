import { type Query, REPO, WINDOW } from "./shared";

export const overview = {
	pulse: {
		title: "Cross-repository pulse",
		description: "Activity in the selected window. Waiting items are the current entries on open PRs and quests.",
		sql: `SELECT merged_prs, spend_usd, sub_spend_usd, incomplete_sessions, escaped_bugs,
			prs_waiting + quests_waiting AS open_waiting_items
			FROM (SELECT sum(merged) AS merged_prs FROM ui_merges WHERE ${WINDOW} AND ${REPO}) AS m,
				(SELECT sum(spend) AS spend_usd, sumOrNull(sub_spend) AS sub_spend_usd, sum(incomplete_count) AS incomplete_sessions FROM ui_spend WHERE ${WINDOW} AND ${REPO}) AS s,
				(SELECT count() AS escaped_bugs FROM ui_bugs WHERE ${WINDOW} AND ${REPO}) AS b,
				(SELECT sum(waiting) AS prs_waiting FROM ui_open_prs WHERE ${REPO}) AS p,
				(SELECT sum(waits) AS quests_waiting FROM ui_quests WHERE ${REPO}) AS q`,
	},
	health: {
		title: "Ingestion health",
		description:
			"Hosts with a heartbeat in the last 2 hours, hosts quiet longer or never heard, and streams never seen. Quiet streams and empty polls are not gaps; queue staleness and disabled streams follow server configuration, so only Sources and /api/health show them.",
		sql: `SELECT active_hosts, quiet_hosts, missing_streams
			FROM (SELECT countIf(host_status = 'active') AS active_hosts, countIf(host_status IN ('stale', 'no heartbeat')) AS quiet_hosts
				FROM ui_host_coverage WHERE ${WINDOW}) AS h,
				(SELECT countIf(status = 'never-seen') AS missing_streams
					FROM ui_ingestion_health WHERE ${WINDOW}) AS i`,
	},
	attribution: {
		title: "Spend attribution",
		description:
			"The window's spend on sessions naming a PR or quest, the unclaimed rest, and sessions whose spend is a lower bound.",
		sql: `SELECT 100 * sum(attributed_spend) / nullIf(sum(spend), 0) AS attributed_pct,
			sum(attributed_spend) AS attributed_usd, sum(spend) - attributed_usd AS unclaimed_usd,
			sum(incomplete_count) AS incomplete_sessions, sumMap(incomplete_reasons) AS incomplete_reasons FROM ui_spend WHERE ${WINDOW} AND ${REPO}`,
	},
	ingestion: {
		title: "Stream freshness",
		description:
			"Each stream's status, latest observation and arrival, and arrivals in the window, gaps first. A delayed upload of old data arrives late but never freshens the observation. Queue staleness and disabled streams follow server configuration, so only Sources and /api/health show them. App repositories count those admitted now.",
		sql: `SELECT stream, status, reason, observed_at, dateDiff('second', observed_at, now64(3)) / 3600 AS age_hours,
			latest_at, events
			FROM ui_ingestion_health WHERE ${WINDOW}
			ORDER BY indexOf(['never-seen', 'quiet', 'fresh (empty)', 'fresh'], status), stream`,
	},
	coverage: {
		title: "Host coverage",
		description:
			"What each host seen in the last 30 days sent in the window, quiet hosts first. Decisions count under their session's host, or (unknown) when that session never arrived or names the backfill's placeholder host. Historical imports fall outside every window.",
		sql: `SELECT host, host_status, last_heartbeat_at, sessions, reviews, decisions, gate_runs, cache_savings, quota_samples
			FROM ui_host_coverage WHERE ${WINDOW} ORDER BY host_status = 'active', host`,
	},
} satisfies Record<string, Query>;
