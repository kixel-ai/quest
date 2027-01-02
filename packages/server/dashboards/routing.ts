import { EXCLUDED, EXPERIMENTS, type Experiment } from "@kixel-ai/quest-core/experiments";
import { spendScale } from "../src/shared/spend";
import { ENDED_EXPERIMENTS } from "./experiments";
// The routing view's reads over migration 0046's per-PR views: writer cells, reviewer seat cells, the A/B
// arms, merged PR coverage by host, and the PRs behind a cell. Reports filter them by `where`; the Models tab reads
// them across every repository.

/** A cell with fewer PRs than this reads as thin: still shown, and marked. */
export const THIN = 10;
/** The standard normal quantiles behind every 95% interval and the A/B targets' 80% power. */
const Z = 1.959964;
const Z_POWER = 0.841621;
/** The 7-day escape rates every A/B target is sized to tell apart: its control arm's 10% against 15%. */
const BASE_ESCAPE = 0.1;
const DETECTED_ESCAPE = 0.15;
/** An arm's ETA extrapolates its merges over the last two weeks, or since its A/B started if later. */
const RATE_DAYS = 14;

const shares = (experiment: Experiment): Record<string, number> =>
	Object.fromEntries(experiment.arms.map(({ arm, share }) => [arm, share]));

/**
 * Size each comparison against control by share at 5% two-sided significance and 80% power.
 * The shared control needs enough mature PRs for the most demanding comparison.
 */
export function targets(experiment: Experiment): Record<string, number> {
	const { control } = experiment;
	const controlShare = shares(experiment)[control];
	if (!controlShare || experiment.arms.length < 2) throw new Error("An experiment needs a control and a treatment");
	const result: Record<string, number> = { [control]: 0 };
	for (const { arm: treated, share } of experiment.arms) {
		if (treated === control) continue;
		const k = share / controlShare;
		const [p1, p2] = [BASE_ESCAPE, DETECTED_ESCAPE];
		const pooled = (p1 + k * p2) / (1 + k);
		const n =
			(Z * Math.sqrt(pooled * (1 - pooled) * (1 + 1 / k)) + Z_POWER * Math.sqrt(p1 * (1 - p1) + (p2 * (1 - p2)) / k)) **
				2 /
			(p2 - p1) ** 2;
		result[control] = Math.max(result[control]!, Math.ceil(n));
		result[treated] = Math.ceil(k * n);
	}
	return result;
}

const quote = (s: string) => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const list = (values: readonly string[]) => values.map(quote).join(", ");
const literal = (entries: [string, number][]) => `map(${entries.map(([k, v]) => `${quote(k)}, ${v}`).join(", ")})`;

/** `hits` of `n` as a percentage, and its 95% Wilson interval's bounds; null without a sample. */
function rate(hits: string, n: string, name: string) {
	const p = `(${hits}) / (${n})`;
	const center = `(${p} + ${Z * Z} / (2 * (${n})))`;
	const spread = `${Z} * sqrt(${p} * (1 - ${p}) / (${n}) + ${Z * Z} / (4 * pow(${n}, 2)))`;
	const bound = (sign: "-" | "+") =>
		`if(${n} = 0, NULL, 100 * (${center} ${sign} ${spread}) / (1 + ${Z * Z} / (${n})))`;
	return `if(${n} = 0, NULL, 100 * ${p}) AS ${name}_pct, ${bound("-")} AS ${name}_low_pct, ${bound("+")} AS ${name}_high_pct`;
}

/** Half the 95% normal interval on the mean cost per merged PR; null under two merged PRs. */
const MARGIN = `if(merged_prs < 2, NULL, ${Z} * stddevSampIf(total_cost, landed_at IS NOT NULL) / sqrt(merged_prs))`;

/** The mean cost per merged PR with its 95% normal interval and median, over rows `landed_at` marks merged. */
const MERGED_COST = `countIf(landed_at IS NOT NULL) AS merged_prs,
	if(merged_prs = 0, NULL, avgIf(total_cost, landed_at IS NOT NULL)) AS mean_usd,
	mean_usd - ${MARGIN} AS mean_low_usd, mean_usd + ${MARGIN} AS mean_high_usd,
	if(merged_prs = 0, NULL, quantileExactIf(0.5)(total_cost, landed_at IS NOT NULL)) AS median_usd,
	(countIf(landed_at IS NOT NULL AND NOT total_cost_complete) = 0)::Bool AS mean_usd_complete`;

/** Mature 7- and 28-day escape rates with their Wilson intervals. */
const ESCAPES = `countIf(mature_7d) AS merged_7d, countIf(escaped_7d) AS escaped_7d, ${rate("escaped_7d", "merged_7d", "escape_7d")},
	countIf(mature_28d) AS merged_28d, countIf(escaped_28d) AS escaped_28d, ${rate("escaped_28d", "merged_28d", "escape_28d")}`;

/** Each writer cell's quality and cost over its PRs, lifetime. */
export const writers = (where: string) => `SELECT cell, size, harness, model, effort, count() AS prs, ${MERGED_COST},
	if(countIf(reviewed) = 0, NULL, avgIf(first_round_findings, reviewed)) AS first_round_findings_per_pr,
	if(countIf(reviewed) = 0, NULL, avgIf(rounds, reviewed)) AS rounds_per_pr,
	100 * countIf(fell_through) / prs AS fall_through_pct, ${ESCAPES},
	(prs < ${THIN})::Bool AS thin
	FROM ui_writer_pulls WHERE ${where} GROUP BY cell, size, harness, model, effort
	ORDER BY size, harness, model, effort`;

/** Each reviewer seat cell's returns over the PRs it reviewed, lifetime. */
export const reviewers = (where: string) => `SELECT cell, size, harness, model, effort, seat,
	uniqExact(repository_id, repository, number) AS prs, sum(cost) AS spend_usd, spend_usd / prs AS per_pr_usd, sumOrNull(sub_cost) AS sub_spend_usd,
	sub_spend_usd / prs AS sub_per_pr_usd,
	sum(findings) / prs AS findings_per_pr, sum(fixed) AS fixed_findings, fixed_findings / prs AS fixed_per_pr,
	sum(fixed + refuted + deferred) AS settled_findings, 100 * fixed_findings / nullIf(settled_findings, 0) AS fixed_pct,
	100 * sum(refuted) / nullIf(settled_findings, 0) AS refuted_pct, sum(open) AS open_findings,
	sum(superseded) AS superseded_findings, countIf(wrong_approach) AS wrong_approach_prs, sum(unique_fixed) AS unique_catches,
	countIf(shared) AS shared_prs, unique_catches / nullIf(shared_prs, 0) AS unique_per_pr,
	arraySum(x -> x.4, groupUniqArray((repository_id, repository, number, r.missed_bugs))) AS missed_bugs, missed_bugs / prs AS missed_per_pr,
	spend_usd / nullIf(fixed_findings, 0) AS per_fix_usd, sub_spend_usd / nullIf(fixed_findings, 0) AS sub_per_fix_usd,
	(sum(incomplete_rounds) = 0)::Bool AS spend_usd_complete,
	min(sub_cost_complete)::Bool AS sub_spend_usd_complete, (prs < ${THIN})::Bool AS thin
	FROM ui_reviewer_pulls AS r WHERE ${where} GROUP BY cell, size, harness, model, effort, seat
	ORDER BY size, harness, model, effort, seat`;

/** The active draws, then the ended ones, whose recorded arms stay readable. */
const registry: readonly Experiment[] = [...EXPERIMENTS, ...ENDED_EXPERIMENTS];

/** Keep unobserved arms visible on the dashboard without manufacturing observations in reports. */
export const designs = `SELECT a.1 AS cohort, a.2 AS surface, a.3 AS control, a.4 AS arm, a.5 AS label,
	a.6 AS share, a.7 AS target_prs, a.8 AS ended, concat('arm:', cohort, ':', arm) AS cell
	FROM (SELECT arrayJoin([${registry.flatMap((x) => x.arms.map((a) => `(${list([x.id, x.surface, x.control, a.arm, a.label])}, ${a.share}, ${targets(x)[a.arm]}, ${quote(x.end ?? "")})`)).join(",")}]) AS a)`;

/**
 * Each PR's sessions matching `where`, open or ended, priced in API and subscription dollars. As in v_wasted_spend, cap
 * a session's parts at its total and leave any residual unpriced on subscriptions before splitting it across its PRs.
 */
const prSpend = (where: string) => `SELECT id, unresolved, pull_number, count() AS sessions, sum(share_usd) AS usd,
	sumOrNull(share_sub) AS sub, min(complete)::Bool AS priced, min(sub_priced)::Bool AS sub_complete
	FROM (
		WITH (SELECT aliases FROM v_alias_lookup) AS aliases,
			(SELECT multipliers FROM v_subscription_multipliers) AS multipliers,
			arraySum(m -> m.cost, models) AS recorded, ${spendScale},
			arrayFilter(m -> mapContains(multipliers, ifNull(m.model, '')), models) AS known
		SELECT if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2)) AS id,
			if(id = 0, repository, '') AS unresolved,
			arrayJoin(pulls) AS pull_number, cost / length(pulls) AS share_usd, cost_complete AS complete,
			if(empty(known), NULL, arraySum(m -> m.cost / multipliers[ifNull(m.model, '')], known) * scale / length(pulls)) AS share_sub,
			cost_complete AND notEmpty(known) AND length(known) = length(models) AND cost - recorded <= 1e-9 AS sub_priced
		FROM v_priced_sessions
		WHERE notEmpty(pulls) AND ${where}
	)
	GROUP BY id, unresolved, pull_number`;

// Charge model-priced subscription spend to the original PR and divide each follow-up among distinct culprits,
// just as v_pr_cost does for API dollars. A fix with no recorded sessions leaves its culprits incomplete.
const subscriptions = `SELECT dest.1 AS id, dest.2 AS unresolved, dest.3 AS number,
	sumOrNull(s.sub / dest.4) AS sub_cost, min(s.sessions > 0 AND s.sub_complete)::Bool AS sub_complete
	FROM (${prSpend("true")}) AS s FULL JOIN (
		SELECT fix_repository_id, fix, groupUniqArray((repository_id, culprit)) AS culprits
		FROM v_breakage_links WHERE fix != 0 AND culprit != 0 GROUP BY fix_repository_id, fix
	) AS f ON s.id = f.fix_repository_id AND s.pull_number = f.fix
	ARRAY JOIN arrayConcat(if(s.sessions = 0, [], [(s.id, s.unresolved, s.pull_number, toUInt64(1))]),
		arrayMap(c -> (c.1, '', c.2, length(culprits)), culprits)) AS dest
	GROUP BY id, unresolved, number`;

// Collapse all seats (including restarts) before expanding a PR into concurrent review experiments.
// Keep the earliest real draw across seats, or 'excluded' if every recorded entry says so.
// Include PR advising spend (tiebreaker and advisor turns) so reviewer experiments that change advisor frequency
// reflect their full review-and-advisor cost.
const reviewed = `WITH reviews AS (
		SELECT repository_id, repository, number, any(size) AS review_size,
			mapApply((k, v) -> (k, v.4), minMap(draws)) AS assignments, min(started_at) AS review_started, sum(cost) AS usd,
			sumOrNull(sub_cost) AS sub, sum(incomplete_rounds)=0 AS priced, min(sub_cost_complete)::Bool AS sub_complete,
			sum(rounds) AS n, sum(findings) AS found, sum(fixed) AS fixes, sum(refuted) AS rejected,
			sum(fixed+refuted+deferred) AS settled, sum(unique_fixed) AS catches, max(shared) AS shared_head,
			max(wrong_approach) AS wrong, max(missed_bugs) AS missed
		FROM ui_reviewer_pulls GROUP BY repository_id, repository, number
	), advising AS (${prSpend("role = 'advising'")}), outcomes AS (
		SELECT repository_id, repository, number, minOrNull(landed_at) AS landed, max(mature_7d) AS mature,
			max(mature_7d AND escaped_7d) AS escaped FROM v_merge_outcomes GROUP BY repository_id, repository, number
	)
	SELECT p.repository AS repository, p.number AS number, p.title AS title,
		if(position(p.repository,' ')=0,concat('https://github.com/',p.repository,'/pull/',toString(p.number)),NULL) AS pr_url,
		coalesce(p.size,r.review_size) AS size, coalesce(r.review_started, p.opened_at) AS started_at, l.landed AS landed_at, l.mature AS mature_7d, l.escaped AS escaped_7d,
		r.assignments AS experiments, r.usd + a.usd AS review_cost, (r.priced AND (a.sessions = 0 OR a.priced)) AS review_complete,
		coalesce(r.sub + a.sub, r.sub, a.sub) AS sub_cost,
		(r.sub_complete AND (a.sessions = 0 OR a.sub_complete)) AS sub_complete, r.n AS rounds, r.found AS findings, r.fixes AS fixed,
		r.rejected AS refuted, r.settled AS settled, r.catches AS catches, r.shared_head AS shared, r.wrong AS wrong,
		r.missed AS missed
	FROM v_pulls AS p
	INNER JOIN reviews AS r USING (repository_id,repository,number)
	LEFT JOIN outcomes AS l USING (repository_id,repository,number)
	LEFT JOIN advising AS a ON (p.repository_id,if(p.repository_id=0,p.repository,''),p.number)=(a.id,a.unresolved,a.pull_number)
	WHERE r.n>0`;

/** Expand each source once for all its draws, shared by the report and the drill-down. */
export function experimentQueries(tracked: readonly Experiment[]) {
	const since = (x: Experiment) =>
		`greatest(toDateTime64(${quote(x.start)},3,'UTC'),now64(3)-INTERVAL ${RATE_DAYS} DAY)`;
	const draws = (writer: boolean) =>
		tracked
			.filter((x) => (x.surface === "writer") === writer)
			.map((x) => {
				const id = quote(x.id);
				// Recorded draws already incorporate review level upgrades beyond the PR body size.
				const eligible = `size IN (${list(x.sizes)})`;
				const recent = `${writer ? "quest IS NOT NULL" : "rounds>0"} AND ${eligible} AND started_at >= ${since(x)}`;
				// Cohorts of one question split its sizes, so a PR resized since its draw belongs to the cohort it recorded,
				// and one kept out of the question on purpose to none.
				const settled = tracked
					.filter((each) => each.question === x.question)
					.map((each) => `experiments[${quote(each.id)}] IN (${list([...each.arms.map((a) => a.arm), EXCLUDED])})`);
				// An ended experiment draws nothing, so only its recorded arms count.
				const undrawn = x.end === undefined ? `${recent} AND NOT (${settled.join(" OR ")}), 'unknown', ''` : "''";
				return `(${id}, ${quote(x.surface)}, multiIf(${x.surface === "reviewer" ? "rounds>0" : "true"} AND experiments[${id}] IN (${list(x.arms.map((a) => a.arm))}), experiments[${id}], ${undrawn}), ${since(x)})`;
			});
	const writing = draws(true),
		reviewing = draws(false);
	const assigned = (where: string) => `SELECT *, concat('arm:', in_cohort, ':', in_arm) AS cell FROM (
		SELECT repository, number, title, pr_url, landed_at, mature_7d, escaped_7d, mature_28d, escaped_28d,
			total_cost, total_cost_complete, sub_cost, sub_complete, concat(model,' ',effort) AS ran_writer,
			0 AS rounds, 0 AS findings, 0 AS fixed, 0 AS refuted, 0 AS settled, 0 AS catches, false AS shared,
			false AS wrong, 0 AS missed,
			a.1 AS in_cohort, a.2 AS surface, a.3 AS in_arm, a.4 AS since_at
		FROM (SELECT w.*, s.sub_cost AS sub_cost, s.sub_complete AS sub_complete FROM ui_writer_pulls AS w
			LEFT JOIN (${subscriptions}) AS s ON (w.repository_id,if(w.repository_id=0,w.repository,''),w.number)=(s.id,s.unresolved,s.number))
		ARRAY JOIN [${writing.length ? writing.join(",") : "('','','',now64(3))"}] AS a
		${
			reviewing.length
				? `UNION ALL SELECT repository, number, title, pr_url, landed_at, mature_7d, escaped_7d, false, false,
			review_cost, review_complete, sub_cost, sub_complete, '',
			rounds, findings, fixed, refuted, settled, catches, shared, wrong, missed, a.1, a.2, a.3, a.4
		FROM (${reviewed}) ARRAY JOIN [${reviewing.join(",")}] AS a`
				: ""
		}
	) WHERE in_arm!='' AND ${where}`;
	const ended = tracked.filter((x) => x.end !== undefined).map((x) => x.id);
	/** Each arm's value from `pick`, keyed by its cell. */
	const byArm = (pick: (x: Experiment) => Record<string, number>) =>
		literal(
			tracked.flatMap((x) => Object.entries(pick(x)).map(([arm, n]): [string, number] => [`arm:${x.id}:${arm}`, n])),
		);

	/**
	 * Each arm's PRs, cost and mature escapes, the writers that ran its PRs, its share and target, and its ETA:
	 * when its target-th merged PR matures, extrapolating its merges over its recent window (at least a day) until it
	 * has them. An ended one has no ETA.
	 */
	const experiments = (where: string) => `SELECT in_cohort AS cohort, in_arm AS arm, surface, cell, count() AS prs,
	sum(total_cost) / prs AS per_pr_usd, min(total_cost_complete)::Bool AS spend_usd_complete,
	sumOrNull(sub_cost) / prs AS sub_per_pr_usd,
	sumOrNullIf(sub_cost,landed_at IS NOT NULL) / nullIf(merged_prs,0) AS sub_mean_usd,
	(countIf(NOT sub_complete)=0)::Bool AS sub_usd_complete,
	sum(t.rounds) AS rounds, sum(t.findings)/prs AS findings_per_pr, sum(t.fixed) AS fixed_findings,
	sum(total_cost)/nullIf(fixed_findings,0) AS per_fix_usd, sumOrNull(sub_cost)/nullIf(fixed_findings,0) AS sub_per_fix_usd,
	100*fixed_findings/nullIf(sum(settled),0) AS fixed_pct, 100*sum(refuted)/nullIf(sum(settled),0) AS refuted_pct,
	sum(catches)/nullIf(countIf(shared),0) AS unique_per_pr, countIf(wrong) AS wrong_approach_prs, sum(missed) AS missed_bugs,
	${MERGED_COST}, ${ESCAPES},
	arrayMap(w -> concat(w, ' ×', toString(countEqual(ran, w))), arrayDistinct(groupArrayIf(ran_writer,surface='writer') AS ran))
		AS writers,
	if(in_arm = 'unknown', NULL, ${tracked.length === 0 ? "CAST(NULL, 'Nullable(UInt32)')" : `${byArm(shares)}[cell]`}) AS share,
	if(in_arm = 'unknown', NULL, ${tracked.length === 0 ? "CAST(NULL, 'Nullable(UInt32)')" : `${byArm(targets)}[cell]`}) AS target_prs,
	countIf(landed_at >= since_at) / (greatest(dateDiff('second', since_at, now64(3)), 86400) / 86400)
		AS merged_per_day,
	${
		tracked.length === 0
			? "CAST(NULL, 'Nullable(DateTime64(3, \\'UTC\\'))') AS eta_at"
			: `multiIf(target_prs IS NULL${ended.length ? ` OR in_cohort IN (${list(ended)})` : ""}, NULL, merged_prs >= target_prs,
		arraySort(groupArrayIf(landed_at, landed_at IS NOT NULL))[assumeNotNull(target_prs)] + INTERVAL 7 DAY,
		merged_per_day = 0, NULL,
		now64(3) + toIntervalSecond(toInt64(86400 * (toInt64(target_prs) - toInt64(merged_prs)) / merged_per_day))
			+ INTERVAL 7 DAY) AS eta_at`
	},
	(prs < ${THIN})::Bool AS thin
	FROM (${assigned(where)}) AS t GROUP BY in_cohort, in_arm, surface, cell, since_at ORDER BY cohort, arm = 'unknown', arm`;

	return { assigned, experiments };
}

export const { assigned, experiments } = experimentQueries(registry);

/** Merged PRs landed in the last `days` days by each host that uploaded a session on them, and those no session names. */
export const coverage = (where: string, days: string) => `SELECT host, uniqExact(repository, number) AS prs,
	uniqExactIf((repository, number), complete) AS complete_prs, prs - complete_prs AS incomplete_prs, sum(sessions) AS sessions,
	(SELECT uniqExact(repository, number) FROM ui_pr_coverage
		WHERE landed_at BETWEEN now64(3) - toIntervalDay(${days}) AND now64(3) AND ${where}) AS merged_prs,
	100 * prs / nullIf(merged_prs, 0) AS merged_pct
	FROM ui_pr_coverage WHERE landed_at BETWEEN now64(3) - toIntervalDay(${days}) AND now64(3) AND ${where}
	GROUP BY host ORDER BY host = '(no sessions)' DESC, prs DESC, host`;

/** The PRs behind the writer, reviewer or A/B cell `cell`, newest landing first, reading only the source its prefix names. */
export const cellPulls = (
	where: string,
	cell: string,
) => `SELECT cell, repository, number, title, landed_at, spend_usd, pr_url
	FROM (
		SELECT cell, repository, number, title, landed_at, total_cost AS spend_usd, pr_url FROM ui_writer_pulls
			WHERE startsWith(${cell}, 'writer:')
		UNION ALL SELECT cell, repository, number, title, landed_at, cost, pr_url FROM ui_reviewer_pulls
			WHERE startsWith(${cell}, 'reviewer:')
		UNION ALL SELECT cell, repository, number, title, landed_at, total_cost, pr_url FROM (${assigned("true")})
			WHERE startsWith(${cell}, 'arm:')
	) WHERE cell = ${cell} AND ${where} ORDER BY landed_at DESC NULLS FIRST, repository, number`;
