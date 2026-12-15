// The routing view's reads over migration 0046's per-PR views: writer cells, reviewer seat cells, the running A/B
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

/**
 * One running A/B: its name, its control arm, each arm's share of the draw in 256ths, the writer PR sizes it
 * enrolls, and the UTC date it started drawing. Writer cohorts read the arm a PR's first armed writing session recorded; plan-advice reads the draw its
 * routing recorded, apart by size since M changed shares. `routing.test.ts` holds these to
 * `COHORTS` and `preStartAdvice` in packages/cli/src/models.ts.
 */
export interface Experiment {
	cohort: string;
	control: string;
	arms: Record<string, number>;
	sizes: string[];
	start: string;
}

/** The A/Bs `quest` runs now, so an ended cohort's arms leave the table. */
export const EXPERIMENTS: readonly Experiment[] = [
	{
		cohort: "xs-astra-low",
		control: "A",
		arms: { A: 192, B: 64 },
		sizes: ["XS"],
		start: "2026-12-15",
	},
	{
		cohort: "s-neon-writer",
		control: "A",
		arms: { A: 192, B: 64 },
		sizes: ["S"],
		start: "2026-12-15",
	},
	{
		cohort: "m-neon-writer",
		control: "A",
		arms: { A: 192, B: 64 },
		sizes: ["M"],
		start: "2026-12-15",
	},
	{
		cohort: "l-astra-medium",
		control: "A",
		arms: { A: 192, B: 64 },
		sizes: ["L"],
		start: "2026-12-15",
	},
	{
		cohort: "xl-astra-high",
		control: "A",
		arms: { A: 192, B: 64 },
		sizes: ["XL"],
		start: "2026-12-15",
	},
	{
		cohort: "plan-advice-M",
		control: "control",
		arms: { advised: 192, control: 64 },
		sizes: ["M"],
		start: "2026-12-13",
	},
	{
		cohort: "plan-advice-L/XL",
		control: "control",
		arms: { advised: 192, control: 64 },
		sizes: ["L", "XL"],
		start: "2026-12-09",
	},
];

/**
 * Each arm's mature merged PRs for one design per A/B: the control arm at a {@link BASE_ESCAPE} 7-day escape rate
 * against {@link DETECTED_ESCAPE} in the other, at 5% two-sided significance and 80% power, with the arms' sizes in
 * the ratio of their shares.
 */
export function targets({ control, arms }: Experiment): Record<string, number> {
	const [treated, ...rest] = Object.keys(arms).filter((arm) => arm !== control);
	if (treated === undefined || rest.length > 0 || arms[control] === undefined)
		throw new Error("an A/B has one control arm and one treated arm");
	const k = arms[treated]! / arms[control]!;
	const [p1, p2] = [BASE_ESCAPE, DETECTED_ESCAPE];
	const pooled = (p1 + k * p2) / (1 + k);
	const n =
		(Z * Math.sqrt(pooled * (1 - pooled) * (1 + 1 / k)) +
			Z_POWER * Math.sqrt(p1 * (1 - p1) + (p2 * (1 - p2)) / k)) **
			2 /
		(p2 - p1) ** 2;
	return { [control]: Math.ceil(n), [treated]: Math.ceil(k * n) };
}

const quote = (s: string) => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const list = (values: string[]) => values.map(quote).join(", ");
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
	100 * countIf(handed_back) / prs AS hand_back_pct, 100 * countIf(fell_through) / prs AS fall_through_pct, ${ESCAPES},
	(prs < ${THIN})::Bool AS thin
	FROM ui_writer_pulls WHERE ${where} GROUP BY cell, size, harness, model, effort
	ORDER BY size, harness, model, effort`;

/** Each reviewer seat cell's returns over the PRs it reviewed, lifetime. */
export const reviewers = (where: string) => `SELECT cell, size, harness, model, effort, seat, count() AS prs,
	sum(cost) AS spend_usd, spend_usd / prs AS per_pr_usd, sumOrNull(sub_cost) AS sub_spend_usd,
	sub_spend_usd / prs AS sub_per_pr_usd,
	sum(findings) / prs AS findings_per_pr, sum(fixed) AS fixed_findings, fixed_findings / prs AS fixed_per_pr,
	sum(fixed + refuted + deferred) AS settled_findings, 100 * fixed_findings / nullIf(settled_findings, 0) AS fixed_pct,
	100 * sum(refuted) / nullIf(settled_findings, 0) AS refuted_pct, sum(open) AS open_findings,
	sum(superseded) AS superseded_findings, countIf(wrong_approach) AS wrong_approach_prs, sum(unique_fixed) AS unique_catches,
	countIf(shared) AS shared_prs, unique_catches / nullIf(shared_prs, 0) AS unique_per_pr, sum(missed_bugs) AS missed_bugs, missed_bugs / prs AS missed_per_pr,
	spend_usd / nullIf(fixed_findings, 0) AS per_fix_usd, sub_spend_usd / nullIf(fixed_findings, 0) AS sub_per_fix_usd,
	(sum(incomplete_rounds) = 0)::Bool AS spend_usd_complete, (prs < ${THIN})::Bool AS thin
	FROM ui_reviewer_pulls WHERE ${where} GROUP BY cell, size, harness, model, effort, seat
	ORDER BY size, harness, model, effort, seat`;

const previousM: Experiment = {
	cohort: "plan-advice-M-25%",
	control: "control",
	arms: { advised: 64, control: 192 },
	sizes: ["M"],
	start: "2026-12-09",
};
const unknownM = "plan-advice-M-unknown";

/** Build both reads from the same designs so every arm drills down to its own PRs. */
export function experimentQueries(active: readonly Experiment[]) {
	const writerCohorts = active.filter((x) => !x.cohort.startsWith("plan-advice-"));
	const adviceCohorts = active.filter((x) => x.cohort.startsWith("plan-advice-"));
	const designs = [...active, previousM];
	const windows = [...designs, { cohort: unknownM, start: previousM.start }];
	/** When each running A/B's recent window opens: the last {@link RATE_DAYS} days, or since it started if later. */
	const since = (cohort: string) =>
		`greatest(map(${windows.map((x) => `${quote(x.cohort)}, toDateTime64(${quote(x.start)}, 3, 'UTC')`).join(", ")})[${cohort}],
		now64(3) - INTERVAL ${RATE_DAYS} DAY)`;
	/** The running cohort a quest PR of `size` would enroll in, from `experiments`, or ''. */
	const enrolled = (experiments: readonly Experiment[], size: string) =>
		experiments.length === 0
			? "''"
			: `multiIf(${experiments.map((x) => `${size} IN (${list(x.sizes)}), ${quote(x.cohort)}`).join(", ")}, '')`;

	const advice = `multiIf(coalesce(advice_size, size, '') != 'M', ${enrolled(adviceCohorts, "ifNull(advice_size, size)")},
		advice_phase = 1, '${previousM.cohort}', advice_phase = 2, 'plan-advice-M', '${unknownM}')`;

	/**
	 * Each written PR once per running A/B it belongs to, by the arm it was assigned, never the writer that ran: a
	 * writer cohort's arm from its first armed writing session, and plan-advice's recorded draw. A quest PR at a running
	 * cohort's size whose first writing session started in its recent window with no assignment on record counts under
	 * arm `unknown`, never control; it may be ineligible, as an advice-role quest is.
	 */
	const assigned = (where: string) => `SELECT repository, number, title, pr_url, harness, model, effort, landed_at,
	total_cost, total_cost_complete, mature_7d, escaped_7d, mature_28d, escaped_28d, tupleElement(a, 1) AS in_cohort,
	tupleElement(a, 2) AS in_arm, concat('arm:', in_cohort, ':', in_arm) AS cell
	FROM ui_writer_pulls ARRAY JOIN [
		multiIf(arm IS NOT NULL, (ifNull(cohort, ''), assumeNotNull(arm)),
			quest IS NOT NULL AND started_at >= ${since(enrolled(writerCohorts, "size"))},
			(${enrolled(writerCohorts, "size")}, 'unknown'), ('', '')),
		multiIf(plan_advice IS NOT NULL, (${advice}, if(plan_advice, 'advised', 'control')),
			quest IS NOT NULL AND started_at >= ${since(advice)},
			(${advice}, 'unknown'), ('', ''))
	] AS a
	WHERE in_cohort IN (${list(windows.map((x) => x.cohort))}) AND ${where}`;

	/** Each running arm's value from `pick`, keyed by its cell. */
	const byArm = (pick: (x: Experiment) => Record<string, number>) =>
		literal(
			designs.flatMap((x) =>
				Object.entries(pick(x)).map(([arm, n]): [string, number] => [`arm:${x.cohort}:${arm}`, n]),
			),
		);

	/**
	 * Each running arm's PRs, cost and mature escapes, the writers that ran its PRs, its share and target, and its ETA:
	 * when its target-th merged PR matures, extrapolating its merges over its recent window (at least a day) until it
	 * has them.
	 */
	const experiments = (where: string) => `SELECT in_cohort AS cohort, in_arm AS arm, cell, count() AS prs,
	${MERGED_COST}, ${ESCAPES},
	arrayMap(w -> concat(w, ' ×', toString(countEqual(ran, w))), arrayDistinct(groupArray(concat(model, ' ', effort)) AS ran))
		AS writers,
	if(in_arm = 'unknown' OR in_cohort = '${unknownM}', NULL, ${byArm((x) => x.arms)}[cell]) AS share,
	if(in_arm = 'unknown' OR in_cohort = '${unknownM}', NULL, ${byArm(targets)}[cell]) AS target_prs,
	countIf(landed_at >= ${since("in_cohort")}) / (greatest(dateDiff('second', ${since("in_cohort")}, now64(3)), 86400) / 86400)
		AS merged_per_day,
	multiIf(target_prs IS NULL, NULL, merged_prs >= target_prs,
		arraySort(groupArrayIf(landed_at, landed_at IS NOT NULL))[assumeNotNull(target_prs)] + INTERVAL 7 DAY,
		merged_per_day = 0, NULL,
		now64(3) + toIntervalSecond(toInt64(86400 * (toInt64(target_prs) - toInt64(merged_prs)) / merged_per_day))
			+ INTERVAL 7 DAY) AS eta_at,
	(prs < ${THIN})::Bool AS thin
	FROM (${assigned(where)}) GROUP BY in_cohort, in_arm, cell ORDER BY cohort, arm = 'unknown', arm`;

	return { assigned, experiments };
}

export const { assigned, experiments } = experimentQueries(EXPERIMENTS);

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
