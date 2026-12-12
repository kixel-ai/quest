import { UNATTRIBUTED } from "../src/task-cache";

// Every panel reads the `ui_*` views with SQL Grafana interpolates: `${name:sqlstring}` quotes a variable's value, and
// the ClickHouse data source's `$__conditionalAll(condition, $name)` keeps `condition` unless `$name` selects All.
// `quest query` runs the same views.

/** The reporting window `$days` selects: 1, 7 or 30 days. */
const DAYS = "toUInt16(${days:sqlstring})";
const WINDOW = `days = ${DAYS}`;
/** Daily count charts list every day of the window, so a quiet day reads as zero rather than a gap. */
const FILL = `ORDER BY day WITH FILL FROM toDate(now64(3) - toIntervalDay(${DAYS}), 'UTC') TO toDate(now64(3), 'UTC') + 1`;
const REPO = "$__conditionalAll(repository = ${repo:sqlstring}, $repo)";
const HOST = "$__conditionalAll(host = ${host:sqlstring}, $host)";
const MILESTONE = "$__conditionalAll(milestone = ${milestone:sqlstring}, $milestone)";
/** The cell `$cell` selects, as the routing views name their writer, reviewer and A/B cells. */
const CELL = "$__conditionalAll(cell = ${cell:sqlstring}, $cell)";
const STATE = "$__conditionalAll(state = ${state:sqlstring}, $state)";
/** One PR, which PR Detail's `$repo` and `$pr` always name. */
const PR = "repository = ${repo:sqlstring} AND number = toUInt32OrZero(${pr:sqlstring})";
/**
 * Sources keyed by repository ID take the label {@link shown} gives a row: a plain name selects the resolved rows posted
 * under it, `<name> (id 0)` the unresolved rows posted under that name, and `<name> (id N)` ID N whatever its rows' names.
 */
const REPO_ID = `$__conditionalAll(if(repository_id = 0, \${repo:sqlstring} = concat(repository, ' (id 0)'),
	\${repo:sqlstring} = repository OR endsWith(\${repo:sqlstring}, concat(' (id ', toString(repository_id), ')'))), $repo)`;

/** The label of an ID-keyed row: its repository's, or an unresolved row's name marked `(id 0)`, which {@link REPO_ID}
 * reads. Apply it outside the filtered read, so the label never shadows the `repository` column the filter compares. */
export function shown(label = "repository") {
	return `if(repository_id = 0, concat(${label}, ' (id 0)'), ${label})`;
}

/**
 * The key ordering milestones as `comparePaths` does: each run of digits zero-padded so it compares by value, `m10`
 * after `m9`, then the raw name.
 */
export const MILESTONE_ORDER = `arrayStringConcat(arrayMap(t -> if(match(t, '^[0-9]'), leftPad(t, 20, '0'), t),
	extractAll(milestone, '[0-9]+|[^0-9]+'))), milestone`;

/** Chart SQL sorted by its time column, as Grafana needs to turn long rows into one series per label. */
const byTime = (sql: string, order: string) => `SELECT * FROM (${sql}) ORDER BY ${order}`;

const queueDurations = (kind: "wait" | "build") => `SELECT hour, ${shown()} AS queue, base,
	p50_${kind}_ms, p95_${kind}_ms, max_${kind}_ms FROM ui_queue_timings
	WHERE ${WINDOW} AND ${REPO_ID} AND max_${kind}_ms IS NOT NULL ORDER BY hour, queue, base`;
const jobTrend = (fields: string) => `SELECT hour, repository, workflow, job, ${fields}
	FROM ui_ci_trend WHERE ${WINDOW} AND ${REPO} ORDER BY hour, repository, workflow, job`;
const REGRESSION_NOTE =
	"Runs, failures, resources and Nix counts cover every attempt; wall times cover successful attempts only. Regressions count attempts, including failed and cancelled ones, whose wall or CPU time exceeded twice the median of the preceding week's successes, or that built Nix paths locally after a median of zero, once at least three prior successes report that metric.";

/** A cell with fewer PRs than this reads as thin: still shown, and marked. */
export const THIN = 10;
/** The standard normal quantiles behind every 95% interval and the A/B targets' 80% power. */
const Z = 1.959964;
const Z_POWER = 0.841621;
/** The escape rates the A/B targets size each arm to tell apart: a 10% baseline against a 15% treatment. */
const BASE_ESCAPE = 0.1;
const DETECTED_ESCAPE = 0.15;
/** Recent merges per day set an arm's ETA from the last two weeks of landings. */
const RATE_DAYS = 14;

/** `hits` of `n` as a percentage, and its 95% Wilson interval's bounds; null without a sample. */
function rate(hits: string, n: string, name: string) {
	const p = `(${hits}) / (${n})`;
	const center = `(${p} + ${Z * Z} / (2 * (${n})))`;
	const spread = `${Z} * sqrt(${p} * (1 - ${p}) / (${n}) + ${Z * Z} / (4 * pow(${n}, 2)))`;
	const bound = (sign: "-" | "+") =>
		`if(${n} = 0, NULL, 100 * (${center} ${sign} ${spread}) / (1 + ${Z * Z} / (${n})))`;
	return `if(${n} = 0, NULL, 100 * ${p}) AS ${name}_pct, ${bound("-")} AS ${name}_low_pct, ${bound("+")} AS ${name}_high_pct`;
}

/** Half the 95% normal interval on the mean landed cost per merged PR; null under two merged PRs. */
const MARGIN = `if(merged_prs < 2, NULL, ${Z} * stddevSampIf(total_cost, landed_at IS NOT NULL) / sqrt(merged_prs))`;

/** The mean landed cost per merged PR with its 95% normal interval and median, over rows `landed_at` marks merged. */
const MERGED_COST = `countIf(landed_at IS NOT NULL) AS merged_prs,
	if(merged_prs = 0, NULL, avgIf(total_cost, landed_at IS NOT NULL)) AS mean_usd,
	mean_usd - ${MARGIN} AS mean_low_usd, mean_usd + ${MARGIN} AS mean_high_usd,
	if(merged_prs = 0, NULL, quantileExactIf(0.5)(total_cost, landed_at IS NOT NULL)) AS median_usd,
	(countIf(landed_at IS NOT NULL AND NOT total_cost_complete) = 0)::Bool AS mean_usd_complete,
	mean_usd_complete AS mean_low_usd_complete, mean_usd_complete AS mean_high_usd_complete,
	mean_usd_complete AS median_usd_complete`;

/** Mature 7- and 28-day escape rates with their Wilson intervals. */
const ESCAPES = `countIf(mature_7d) AS merged_7d, countIf(escaped_7d) AS escaped_7d, ${rate("escaped_7d", "merged_7d", "escape_7d")},
	countIf(mature_28d) AS merged_28d, countIf(escaped_28d) AS escaped_28d, ${rate("escaped_28d", "merged_28d", "escape_28d")}`;

/** Each writer cell's quality and cost over its PRs, lifetime, from ui_writer_pulls. */
const WRITERS = `SELECT cell, size, harness, model, effort, count() AS prs, ${MERGED_COST},
	if(countIf(reviewed) = 0, NULL, avgIf(first_round_findings, reviewed)) AS first_round_findings_per_pr,
	if(countIf(reviewed) = 0, NULL, avgIf(rounds, reviewed)) AS rounds_per_pr,
	100 * countIf(handed_back) / prs AS hand_back_pct, 100 * countIf(fell_through) / prs AS fall_through_pct, ${ESCAPES},
	(prs < ${THIN})::Bool AS thin
	FROM ui_writer_pulls WHERE ${REPO} GROUP BY cell, size, harness, model, effort`;

/** Each reviewer seat cell's returns over the PRs it reviewed, lifetime, from ui_reviewer_pulls. */
const REVIEWERS = `SELECT cell, size, harness, model, effort, seat, count() AS prs, sum(cost) AS spend_usd,
	spend_usd / prs AS per_pr_usd, sum(findings) / prs AS findings_per_pr, sum(fixed) AS fixed_findings,
	fixed_findings / prs AS fixed_per_pr, sum(fixed + refuted + deferred) AS settled_findings,
	100 * fixed_findings / nullIf(settled_findings, 0) AS fixed_pct, 100 * sum(refuted) / nullIf(settled_findings, 0) AS refuted_pct,
	sum(open) AS open_findings, sum(superseded) AS superseded_findings, countIf(wrong_approach) AS wrong_approach_prs,
	sum(unique_fixed) AS unique_catches, unique_catches / prs AS unique_per_pr, sum(missed_bugs) AS missed_bugs,
	missed_bugs / prs AS missed_per_pr, spend_usd / nullIf(fixed_findings, 0) AS per_fix_usd,
	(sum(incomplete_rounds) = 0)::Bool AS spend_usd_complete, spend_usd_complete AS per_pr_usd_complete,
	spend_usd_complete AS per_fix_usd_complete, (prs < ${THIN})::Bool AS thin
	FROM ui_reviewer_pulls WHERE ${REPO} GROUP BY cell, size, harness, model, effort, seat`;

/**
 * The merged PRs an arm needs, mature, to tell a ${BASE_ESCAPE * 100}% escape rate from ${DETECTED_ESCAPE * 100}% against
 * its peer arm at 5% significance and 80% power, given its share of the draw in 256ths (the peer holding the rest).
 */
function target(share: string) {
	const k = `((256 - ${share}) / ${share})`;
	const pooled = `((${BASE_ESCAPE} + ${k} * ${DETECTED_ESCAPE}) / (1 + ${k}))`;
	const spread = (p: number) => `${p} * (1 - ${p})`;
	return `toUInt64(ceil(pow(${Z} * sqrt(${pooled} * (1 - ${pooled}) * (1 + 1 / ${k}))
		+ ${Z_POWER} * sqrt(${spread(BASE_ESCAPE)} + ${spread(DETECTED_ESCAPE)} / ${k}), 2) / pow(${DETECTED_ESCAPE} - ${BASE_ESCAPE}, 2)))`;
}

/** One panel's text and SQL. */
export interface Query {
	title: string;
	description?: string;
	sql: string;
}

export const queries = {
	pulse: {
		title: "Cross-repository pulse",
		description: "Activity in the selected window. Waiting items are the current entries on open PRs and quests.",
		sql: `SELECT merged_prs, spend_usd, incomplete_sessions, escaped_bugs,
			prs_waiting + quests_waiting AS open_waiting_items
			FROM (SELECT sum(merged) AS merged_prs FROM ui_merges WHERE ${WINDOW} AND ${REPO}) AS m,
				(SELECT sum(spend) AS spend_usd, sum(incomplete_count) AS incomplete_sessions FROM ui_spend WHERE ${WINDOW} AND ${REPO}) AS s,
				(SELECT count() AS escaped_bugs FROM ui_bugs WHERE ${WINDOW} AND ${REPO}) AS b,
				(SELECT sum(waiting) AS prs_waiting FROM ui_open_prs WHERE ${REPO}) AS p,
				(SELECT sum(waits) AS quests_waiting FROM ui_quests WHERE ${REPO}) AS q`,
	},
	health: {
		title: "Ingestion health",
		description:
			"Hosts with a heartbeat in the last 2 hours, hosts quiet longer or never heard, and streams with no arrivals in the window.",
		sql: `SELECT active_hosts, quiet_hosts, empty_streams
			FROM (SELECT countIf(host_status = 'active') AS active_hosts, countIf(host_status IN ('stale', 'no heartbeat')) AS quiet_hosts
				FROM ui_host_coverage WHERE ${WINDOW}) AS h,
				(SELECT countIf(events = 0) AS empty_streams FROM ui_ingestion_health WHERE ${WINDOW}) AS i`,
	},
	attribution: {
		title: "Spend attribution",
		description:
			"The window's spend on sessions naming a PR or quest, the unclaimed rest, and sessions whose spend is a lower bound.",
		sql: `SELECT 100 * sum(attributed_spend) / nullIf(sum(spend), 0) AS attributed_pct,
			sum(attributed_spend) AS attributed_usd, sum(spend) - attributed_usd AS unclaimed_usd,
			sum(incomplete_count) AS incomplete_sessions FROM ui_spend WHERE ${WINDOW} AND ${REPO}`,
	},
	ingestion: {
		title: "Stream freshness",
		description:
			"Each stream's latest arrival and its arrivals in the window, empty streams first. App repositories count those admitted now.",
		sql: `SELECT stream, latest_at, dateDiff('second', latest_at, now64(3)) / 3600 AS age_hours, events
			FROM ui_ingestion_health WHERE ${WINDOW} ORDER BY events = 0 DESC, stream`,
	},
	coverage: {
		title: "Host coverage",
		description:
			"What each host seen in the last 30 days sent in the window, quiet hosts first. Decisions count under their session's host, or (unknown) when that session never arrived or names the backfill's placeholder host. Historical imports fall outside every window.",
		sql: `SELECT host, host_status, last_heartbeat_at, sessions, reviews, decisions, host_metrics, quota_samples
			FROM ui_host_coverage WHERE ${WINDOW} ORDER BY host_status = 'active', host`,
	},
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
		description: "Select a PR's title for its PR Detail dashboard.",
		sql: `SELECT repository, number, title, dateDiff('second', opened_at, now64(3)) / 86400 AS age_days, waiting,
			review_outcome, pr_url FROM ui_open_prs WHERE ${REPO} ORDER BY age_days DESC, repository, number`,
	},
	spend: {
		title: "Daily spend",
		description:
			"Attributed sessions name a quest or PR. Other sessions count toward unclaimed spend. A day with incomplete sessions is a lower bound.",
		sql: `SELECT day, sum(attributed_spend) AS attributed_usd,
			sum(spend) - attributed_usd AS unclaimed_usd, sum(incomplete_count) AS incomplete_sessions
			FROM ui_spend WHERE ${WINDOW} AND ${REPO} GROUP BY day ${FILL}`,
	},
	breakdown: {
		title: "Spend by dimension",
		description:
			"Model and effort spend follow each session's recorded per-model costs. Cost they leave unexplained has no model.",
		sql: byTime(
			`SELECT day, multiIf(\${dimension:sqlstring} = 'repository', repository, \${dimension:sqlstring} = 'role', role,
				\${dimension:sqlstring} = 'harness', harness, \${dimension:sqlstring} = 'model', model,
				\${dimension:sqlstring} = 'effort', effort, host) AS series,
			uniqExactMerge(sessions_state) AS sessions, sum(spend) AS spend_usd,
			sum(if(\${dimension:sqlstring} IN ('model', 'effort'), incomplete_parts, incomplete_count)) AS incomplete_costs
			FROM ui_spend WHERE ${WINDOW} AND ${REPO} AND throwIf(\${dimension:sqlstring} NOT IN
				('repository', 'role', 'harness', 'model', 'effort', 'host'), 'Unknown spend dimension') = 0
			GROUP BY day, series ORDER BY series, day WITH FILL`,
			"day, series",
		),
	},
	models: {
		title: "Model quality and cost",
		description: "Lifetime across repositories. Escape rates use PRs that have had seven days to mature.",
		sql: `SELECT size, role, model, effort, sessions, spend_usd, spend_usd_complete, reviewed_pulls, rounds_per_pull,
			first_round_findings_per_pull, merged_7d, escaped_7d, escape_pct
			FROM ui_models ORDER BY spend_usd DESC, size, role, model, effort`,
	},
	writerEscapes: {
		title: "Writer cost against escapes, hand-backs and fall-throughs",
		description:
			"Lifetime, one point per writer cell: mean cost per merged PR, its later fixes included, against the percentage of mature merged PRs with an escape within 7 and 28 days and of PRs handed back or whose first writer fell past a routed entry. The writer table lists each cell's PR counts and intervals.",
		sql: `SELECT cell, mean_usd, escape_7d_pct, escape_28d_pct, hand_back_pct, fall_through_pct, prs
			FROM (${WRITERS}) WHERE mean_usd IS NOT NULL ORDER BY cell`,
	},
	writerFindings: {
		title: "Writer cost against first-round findings and review rounds",
		description:
			"Lifetime, one point per writer cell: mean cost per merged PR against first-round findings and review rounds per reviewed PR.",
		sql: `SELECT cell, mean_usd, first_round_findings_per_pr, rounds_per_pr, prs
			FROM (${WRITERS}) WHERE mean_usd IS NOT NULL ORDER BY cell`,
	},
	writers: {
		title: "Writer frontier",
		description: `Lifetime, by the writer that ran each PR (the model with most of its implementing and iterating spend). Cost is per merged PR with its later fixes, with a 95% normal interval and median; rates carry 95% Wilson intervals. Escape rates count only PRs landed at least 7 or 28 days ago. Thin cells have under ${THIN} PRs. Select a cell's PR count to list its PRs.`,
		sql: `${WRITERS} ORDER BY size, harness, model, effort`,
	},
	reviewerRoi: {
		title: "Reviewer cost against catches",
		description:
			"Lifetime, one point per reviewer seat cell: spend per PR reviewed against findings, fixed findings, unique catches, and missed escaped bugs per PR.",
		sql: `SELECT cell, per_pr_usd, findings_per_pr, fixed_per_pr, unique_per_pr, missed_per_pr, prs
			FROM (${REVIEWERS}) ORDER BY cell`,
	},
	reviewers: {
		title: "Reviewer ROI",
		description: `Lifetime, by the model and effort that ran each seat and the PR's quest size. Spend splits each reviewing session, its sub-agents included, over its rounds. Fixed and refuted rates are of settled findings (fixed, refuted or deferred); superseded and still-open findings count apart. Wrong approach counts PRs it scored 0 to 3; unique catches are fixed findings no other seat raised within 3 lines on a head both reviewed; missed bugs are escaped bugs later found in its PRs. Thin cells have under ${THIN} PRs. Select a cell's PR count to list its PRs.`,
		sql: `${REVIEWERS} ORDER BY size, harness, model, effort, seat`,
	},
	experiments: {
		title: "A/B cohorts",
		description: `Lifetime, by cohort, arm, and the writer that ran (plan-advice arms by their draw alone). Target PRs are the mature merged PRs an arm needs to tell a ${BASE_ESCAPE * 100}% 7-day escape rate from ${DETECTED_ESCAPE * 100}% against its peer at 5% significance and 80% power; the ETA is when the target-th merged PR matures at the last ${RATE_DAYS} days' merge rate. Thin rows have under ${THIN} PRs. Select a row's PR count to list its PRs.`,
		sql: `SELECT cell, cohort, arm, model, effort, count() AS prs, ${MERGED_COST}, ${ESCAPES},
			${target("any(share)")} AS target_prs, countIf(landed_at >= now64(3) - toIntervalDay(${RATE_DAYS})) / ${RATE_DAYS} AS merged_per_day,
			multiIf(target_prs IS NULL OR target_prs = 0, NULL,
				merged_prs >= target_prs, arraySort(groupArrayIf(landed_at, landed_at IS NOT NULL))[target_prs] + INTERVAL 7 DAY,
				merged_per_day = 0, NULL,
				now64(3) + toIntervalSecond(toInt64(86400 * (greatest(target_prs, merged_prs) - merged_prs) / merged_per_day)) + INTERVAL 7 DAY)
				AS eta_at,
			(prs < ${THIN})::Bool AS thin
			FROM ui_experiment_pulls WHERE ${REPO} GROUP BY cell, cohort, arm, model, effort
			ORDER BY cohort, arm, model, effort`,
	},
	prCoverageTotals: {
		title: "Merged PR coverage",
		description:
			"PRs landed in the window, the share with any session on record, and the share whose recorded spend is complete.",
		sql: `SELECT uniqExact(repository, number) AS merged_prs,
			100 * uniqExactIf((repository, number), host != '(no sessions)') / nullIf(merged_prs, 0) AS measured_pct,
			100 * (merged_prs - uniqExactIf((repository, number), NOT complete)) / nullIf(merged_prs, 0) AS complete_pct
			FROM ui_pr_coverage WHERE landed_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}`,
	},
	prCoverage: {
		title: "Merged PR coverage by host",
		description:
			"PRs landed in the window by each host that uploaded a session on them, and those no session names. A PR several hosts worked on counts under each; incomplete PRs have spend that is only a lower bound.",
		sql: `SELECT host, uniqExact(repository, number) AS prs,
			100 * prs / nullIf((SELECT uniqExact(repository, number) FROM ui_pr_coverage
				WHERE landed_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}), 0) AS merged_pct,
			uniqExactIf((repository, number), complete) AS complete_prs, prs - complete_prs AS incomplete_prs,
			sum(sessions) AS sessions
			FROM ui_pr_coverage WHERE landed_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}
			GROUP BY host ORDER BY host = '(no sessions)' DESC, prs DESC, host`,
	},
	cellPulls: {
		title: "PRs behind a cell",
		description:
			"The PRs behind the selected writer, reviewer or A/B cell, newest landing first. Spend is the PR's lifetime cost for writers and arms, and the seat's own for reviewers. Select a PR's title for its PR Detail dashboard.",
		sql: `SELECT cell, repository, number, title, landed_at, spend_usd, pr_url FROM (
				SELECT cell, repository, number, title, landed_at, total_cost AS spend_usd, pr_url FROM ui_writer_pulls
				UNION ALL SELECT cell, repository, number, title, merged_at, cost, pr_url FROM ui_reviewer_pulls
				UNION ALL SELECT cell, repository, number, title, landed_at, total_cost, pr_url FROM ui_experiment_pulls
			) WHERE ${CELL} AND ${REPO} ORDER BY cell, landed_at DESC NULLS FIRST, repository, number LIMIT 1000`,
	},
	questCost: {
		title: "Lifetime cost per quest",
		sql: `SELECT repository, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd, total_usd_complete
			FROM ui_quest_cost WHERE ${REPO} ORDER BY total_usd DESC, repository, quest`,
	},
	prCost: {
		title: "Lifetime cost per PR",
		description: "Select a PR's title for its PR Detail dashboard.",
		sql: `SELECT repository, number, title, quest, spend_usd, spend_usd_complete, fix_usd, fix_usd_complete, total_usd,
			total_usd_complete, pr_url FROM ui_pr_cost WHERE ${REPO} ORDER BY total_usd DESC, repository, number`,
	},
	lifecycleStages: {
		title: "PR lifecycle stages",
		description:
			"Median and 90th percentile of each stage over PRs merged in the window, counting only PRs where it was observed. Stages after total overlap the sequential ones.",
		sql: `SELECT stage, count(ms) AS prs, quantileExact(0.5)(ms) AS median_ms, quantileExact(0.9)(ms) AS p90_ms
			FROM ui_pr_lifecycle
			ARRAY JOIN ['claim', 'implement', 'review', 'post-review', 'merge queue', 'total', 'iterating', 'decision wait',
				'person wait', 'agent queue wait'] AS stage,
				[claim_ms, implement_ms, review_ms, post_review_ms, queue_ms, total_ms, iterate_ms, decision_wait_ms,
				person_wait_ms, queue_wait_ms] AS ms, range(1, 11) AS i
			WHERE merged_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}
			GROUP BY i, stage ORDER BY i`,
	},
	lifecycle: {
		title: "Lifecycle per merged PR",
		description: "PRs merged in the window, slowest first. Select a PR's number for its PR Detail dashboard.",
		sql: `SELECT repository, number, title, total_ms, claim_ms, implement_ms, review_ms, post_review_ms, queue_ms,
			iterate_ms, decision_wait_ms, person_wait_ms, queue_wait_ms
			FROM ui_pr_lifecycle WHERE merged_at BETWEEN now64(3) - toIntervalDay(${DAYS}) AND now64(3) AND ${REPO}
			ORDER BY total_ms DESC NULLS LAST, repository, number`,
	},
	rulesSpend: {
		title: "Spend per PR by Quest build",
		description:
			"Lifetime, by each session's Quest build (rules_version), newest first. Select a build to compare builds for the selected repository on Bugs & Follow-ups.",
		sql: `SELECT rules_version, min(first_seen) AS first_used, sum(spent_prs) AS prs, sum(spend_usd) AS total_usd,
			total_usd / nullIf(prs, 0) AS per_pr_usd, (sum(incomplete_sessions) = 0)::Bool AS total_usd_complete,
			total_usd_complete AS per_pr_usd_complete
			FROM ui_rules_deltas WHERE ${REPO} GROUP BY rules_version ORDER BY first_used DESC NULLS LAST, rules_version`,
	},
	prReviews: {
		title: "PR review rounds",
		sql: `SELECT repository, number, head, run, seat, harness, model, effort, round, score, findings, pr_url
			FROM ui_pr_review_rounds WHERE ${REPO} ORDER BY repository, number DESC, head, run, seat, harness, session, round`,
	},
	escapes: {
		title: "Escaped bugs",
		description:
			"Bugs found in the window after their culprit landed, or whose culprit's landing is not on record.",
		sql: `SELECT toDate(found_at) AS day, count() AS escaped_bugs FROM ui_bugs
			WHERE ${WINDOW} AND ${REPO} GROUP BY day ${FILL}`,
	},
	culprits: {
		title: "Culprit rates",
		description:
			"Of PRs landed in the window, the share named by a breakage to date, grouped by observed writer model (implementing or iterating) and the landed head’s review tier. A PR can have several writers.",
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
		description: "Breakages found in the window. A PR's own lifetime list is on its PR Detail dashboard.",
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
	prSpend: {
		title: "Lifetime cost",
		sql: `SELECT spend_usd, fix_usd, total_usd, spend_usd_complete, fix_usd_complete, total_usd_complete, quest, pr_url
			FROM ui_pr_cost WHERE ${PR}`,
	},
	prBenchmark: {
		title: "Lifetime measurements",
		description:
			"Session totals are shared equally over their PRs. Active time excludes timed waits. Wait kinds can overlap. CPU includes measured gated runs and unshared shell groups.",
		sql: `SELECT repository, number, title, risk_tier, risk_reason, review_outcome, sessions,
			input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, active_ms, wait_ms, unknown_ms, observed_cpu_ms,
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
		sql: `SELECT concat('#', toString(number)) AS pr, claim_ms, implement_ms, review_ms, post_review_ms, queue_ms
			FROM ui_pr_lifecycle WHERE ${PR}`,
	},
	prWaits: {
		title: "Lifecycle instants and overlapping waits",
		description:
			"Iteration, decision answer waits, and agents' person and merge-queue waits overlap the stages and each other.",
		sql: `SELECT claimed_at, opened_at, review_started_at, review_ended_at, queued_at, merged_at, total_ms, iterate_ms,
			decision_wait_ms, person_wait_ms, queue_wait_ms FROM ui_pr_lifecycle WHERE ${PR}`,
	},
	prBugs: {
		title: "Culprits and fixes",
		description: "Breakages this PR caused or fixed, across its lifetime.",
		sql: `SELECT found_at, incident, culprit_title, found, finder_reviewer, culprit_tier, culprit_url, fix_url
			FROM ui_bugs WHERE days = 0 AND (
				(repository = \${repo:sqlstring} AND culprit = toUInt32OrZero(\${pr:sqlstring}))
				OR (fix_repository = \${repo:sqlstring} AND fix = toUInt32OrZero(\${pr:sqlstring})))
			ORDER BY found_at DESC, repository, culprit, fix_repository, fix, incident`,
	},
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
		description:
			"Latest poll of eligible PRs per base. PRs awaiting approval are excluded. Polls expire after a week.",
		sql: `SELECT repository, base, depth, queued, testing, oldest_wait_ms, longest_build_ms, at AS refreshed_at
			FROM ui_queue_backlog WHERE ${REPO_ID} ORDER BY depth DESC, oldest_wait_ms DESC, repository, base`,
	},
	ciRuns: {
		title: "CI and merge queue jobs",
		description: REGRESSION_NOTE,
		sql: `SELECT repository, workflow, job, regressions, runs, failures, mean_wall_ms, p50_wall_ms, p95_wall_ms, max_wall_ms
			FROM ui_ci_runs WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, p95_wall_ms DESC, repository, workflow, job`,
	},
	ciResources: {
		title: "Job-scope resources and Nix builds",
		description:
			"CPU, peak RAM, disk I/O and pressure stalls cover the job cgroup. Nix counts also include work by the daemon. Blank cells mean the metric was not reported. " +
			REGRESSION_NOTE,
		sql: `SELECT repository, workflow, job, regressions, cpu_hours, peak_memory_bytes, nix_built_paths, nix_substituted_paths,
			nix_downloaded_bytes, io_read_bytes, io_write_bytes, psi_cpu_ms, psi_memory_ms, psi_io_ms
			FROM ui_ci_runs WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, nix_built_paths DESC, repository, workflow, job`,
	},
	ciStages: {
		title: "CI stages",
		description: "Each stage is compared with the same stage of that job. " + REGRESSION_NOTE,
		sql: `SELECT repository, workflow, job, stage, regressions, runs, failures, mean_wall_ms, p50_wall_ms, p95_wall_ms,
			max_wall_ms, cpu_hours, peak_memory_bytes, nix_built_paths
			FROM ui_ci_stages WHERE ${WINDOW} AND ${REPO} ORDER BY regressions DESC, repository, workflow, job, p95_wall_ms DESC, stage`,
	},
	ciWallTrend: {
		title: "Job wall time",
		description: "Successful attempts only.",
		sql: jobTrend("p50_wall_ms, p95_wall_ms, max_wall_ms"),
	},
	ciResourceTrend: {
		title: "Job-scope CPU hours and peak RAM",
		sql: jobTrend("cpu_hours, peak_memory_bytes"),
	},
	ciNixTrend: {
		title: "Nix paths built locally and substituted",
		sql: jobTrend("nix_built_paths, nix_substituted_paths"),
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
	benchmarks: {
		title: "Benchmark changes",
		description:
			"One- and seven-day windows show each run and its change from the previous sample. The 30-day window shows each day's median and its range.",
		sql: `SELECT repository, branch, job, benchmark, measure, unit, at, value, minimum, maximum, change_pct
			FROM ui_benchmarks WHERE ${WINDOW} AND ${REPO}
			ORDER BY at DESC, repository, branch, job, benchmark, measure, unit, run_id, attempt`,
	},
	benchmarkTrend: {
		title: "Benchmark trend",
		description: "Each series' runs, averaged where runs share a time, or its daily median over 30 days.",
		sql: `SELECT at, repository, branch, job, benchmark, measure, unit, avg(value) AS value
			FROM ui_benchmarks WHERE ${WINDOW} AND ${REPO}
			GROUP BY at, repository, branch, job, benchmark, measure, unit
			ORDER BY at, repository, branch, job, benchmark, measure, unit`,
	},
	flakes: {
		title: "JUnit flake rates",
		description: "Flaky executions divided by non-skipped executions of the same test.",
		sql: `SELECT repository, task, crate, suite, test, executions, flaky,
			100 * flaky / nullIf(executions, 0) AS flaky_pct FROM ui_flakes WHERE ${WINDOW} AND ${REPO}
			ORDER BY flaky_pct DESC NULLS LAST, executions DESC, repository, task, crate, suite, test`,
	},
	hosts: {
		title: "Host utilization",
		description: "Hourly CPU and memory utilization, or daily totals over 30 days.",
		sql: `SELECT hour, host, cpu_pct, memory_pct FROM ui_host_overview WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host`,
	},
	hostQueueWaits: {
		title: "Gate queue and admission waits",
		description: "Mean gate queue time per run and agent admission wait per wait, hourly, or daily over 30 days.",
		sql: `SELECT hour, host, gate_queue_ms_per_run, admit_ms_per_wait FROM ui_host_overview
			WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host`,
	},
	saturation: {
		title: "Host saturation",
		description: "Hourly CPU, peak RAM, PSI stalls, disk headroom, hardware, storage, and network.",
		sql: `SELECT hour, host, person, cpu_pct, peak_load_per_core, peak_ram_pct, swap_peak_bytes, oom_kills,
			cpu_stall_pct, memory_stall_pct, io_stall_pct, disk_free_pct, queued_gates,
			os, arch, cpu_model, cores, memory_available_bytes, cpu_full_stall_pct, memory_full_stall_pct, io_full_stall_pct,
			disk_free_bytes, quest_tasks_bytes, nix_store_bytes, overlay_rx_bytes, overlay_tx_bytes,
			physical_rx_bytes, physical_tx_bytes, active_agents, active_gates
			FROM ui_host_saturation WHERE ${WINDOW} AND ${HOST} ORDER BY hour DESC, host`,
	},
	workloads: {
		title: "Host workload groups",
		sql: `SELECT hour, host, workload, host_cpu_share_pct, cpu_hours, peak_ram_bytes,
			io_read_bytes, io_write_bytes, cpu_stall_ms, memory_stall_ms, io_stall_ms
			FROM ui_host_workloads WHERE ${WINDOW} AND ${HOST} ORDER BY hour DESC, host, cpu_hours DESC, workload`,
	},
	hostCommands: {
		title: "Gate compute by command",
		description: "Includes agent, CI, land, and manual runs. Failure CPU excludes cancellations.",
		sql: `SELECT host, context, repository, pulls, command, recipe, task, crate,
			runs, cpu_hours, peak_ram_bytes, io_read_bytes, io_write_bytes,
			cpu_stall_seconds, memory_stall_seconds, io_stall_seconds, failures, cancellations, failed_cpu_hours
			FROM ui_host_commands WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY cpu_hours DESC NULLS LAST, runs DESC, host, command`,
	},
	hostWaits: {
		title: "Gate queue and agent admission waits",
		sql: `SELECT host, context, repository, pulls, kind, command, recipe, task, crate,
			reason, waits, wait_seconds FROM ui_host_waits WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY wait_seconds DESC, host, kind, reason, command`,
	},
	shellCpu: {
		title: "Shell group CPU",
		description:
			"Overlapping calls share one CPU measurement. Ambiguous historical copies have a separate total that may count the same CPU more than once.",
		sql: `SELECT host, attribution, groups, recorded_copies, cpu_hours FROM ui_shell_cpu
			WHERE ${WINDOW} AND ${HOST} ORDER BY host, attribution`,
	},
	shellExits: {
		title: "Shell exit statuses by command",
		description: "Exit totals cover calls with a status reported by the harness and host metrics enabled.",
		sql: `SELECT host, ${shown()} AS repository, command, calls, measured_exits,
			nonzero_exits FROM (SELECT * FROM ui_shell_exits WHERE ${WINDOW} AND ${HOST} AND ${REPO_ID})
			ORDER BY nonzero_exits DESC, calls DESC, host, command, repository`,
	},
	hostCacheEstimates: {
		title: "Estimated task CPU and wall savings",
		description:
			"Hits use the producing run’s recorded baseline when available. Diff skips use the previous 30 UTC days’ median for the same repository, OS, architecture, tier, and task or crate. Whole Cargo task estimates sum crate timings within each run.",
		sql: `SELECT host, repository, os, arch, task, crate, tier,
			outcome AS lookup_or_skip, provenance AS baseline, hits_or_skips, cpu_estimates, wall_estimates,
			estimated_cpu_hours, estimated_wall_seconds FROM ui_host_cache_estimates WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY estimated_cpu_hours DESC NULLS LAST, hits_or_skips DESC, host, task, lookup_or_skip, baseline`,
	},
	hostCacheCounts: {
		title: "Cache counters and downloaded bytes",
		description:
			"Raw counters from configured mbx and Nix caches, and paths and bytes downloaded from Nix substituters.",
		sql: `SELECT host, cache, nullIf(detail, '') AS substituter,
			counter, count, downloaded_bytes FROM ui_host_cache_counts WHERE ${WINDOW} AND ${HOST}
			ORDER BY host, cache, substituter, counter`,
	},
	promptCache: {
		title: "Estimated prompt-cache savings",
		description:
			"Cached input tokens valued at the difference between standard cached and uncached API list prices for known models.",
		sql: `SELECT host, ${shown()} AS repository, harness, model, cache_read_tokens, unpriced_cache_read_tokens,
			estimated_savings_usd, estimated_savings_usd_complete
			FROM (SELECT * FROM ui_prompt_cache WHERE ${WINDOW} AND ${HOST} AND ${REPO_ID})
			ORDER BY cache_read_tokens DESC, host, repository, harness, model`,
	},
	quota: {
		title: "GitHub quota headroom",
		description:
			"Lowest remaining share sampled per hour, or per day for 30 days, including hosts without a utilization report.",
		sql: `SELECT hour, host, person, resource, remaining_pct FROM ui_quota
			WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host, person, resource`,
	},
	taskCacheRepos: {
		title: "Remote task cache by repository",
		description:
			"Counts each unit in a completed lookup. All lookups group unrecognized anonymous repository and task pairs under Unattributed. Estimated wall seconds saved come from the runs that produced the hits. The reporting window starts at the top of the hour.",
		sql: `SELECT repository, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved
			FROM ui_task_cache AS c WHERE ${WINDOW} AND ${REPO} AND (\${lookups:sqlstring} = 'all' OR authenticated)
			GROUP BY repository ORDER BY lookups DESC, repository`,
	},
	taskCacheTasks: {
		title: "Remote task cache by task",
		description:
			"Flags tasks seen in at least 20 requests with a per-unit hit rate below 10% among the selected lookups. Estimated wall seconds saved come from the producing runs.",
		sql: `SELECT repository, task, sum(c.lookups) AS lookups, sum(c.hits) AS hits,
			100 * hits / lookups AS hit_pct, sum(c.saved_seconds) AS estimated_wall_seconds_saved,
			if(repository != '${UNATTRIBUTED}' AND sum(c.requests) >= 20 AND hit_pct < 10, 'Low hit rate', '') AS status
			FROM ui_task_cache AS c WHERE ${WINDOW} AND ${REPO} AND (\${lookups:sqlstring} = 'all' OR authenticated)
			GROUP BY repository, task ORDER BY status DESC, lookups DESC, repository, task`,
	},
} satisfies Record<string, Query>;

/** A panel's query name. */
export type QueryId = keyof typeof queries;

/** A panel's query by name. */
export const query = (id: QueryId): Query => queries[id];
