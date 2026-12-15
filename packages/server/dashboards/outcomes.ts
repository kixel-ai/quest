// Report filters apply before grouping. Calendar days keep the first and last UTC weeks partial.
const window = (days: string) => `BETWEEN toDate(now(), 'UTC') - toIntervalDay(${days} - 1) AND toDate(now(), 'UTC')`;
const asker = "week, role, harness, model, effort, rules_version";

/** Outcomes by category plus the asker's overall share of decisions made locally. */
export const decisions = (days: string, repo: string) => `SELECT *, 100 * agreed / nullIf(answered,0) AS agreement_pct,
	100 * other_option / nullIf(answered,0) AS alternate_pct, 100 * override / nullIf(answered,0) AS override_pct,
	if(all_categories,100 * unasked / nullIf(surfaced + unasked,0),NULL) AS unasked_pct
FROM (
	SELECT ${asker}, category, toBool(grouping(category)) AS all_categories,
		sum(d.surfaced) AS surfaced, sum(d.answered) AS answered, sum(d.agreed) AS agreed,
		sum(d.other_option) AS other_option, sum(d.override) AS override, sum(d.unasked) AS unasked
	FROM v_decision_convergence AS d WHERE day ${window(days)} AND ${repo}
	GROUP BY GROUPING SETS ((${asker}), (${asker}, category))
)
ORDER BY week DESC, role, harness, model, effort, rules_version, all_categories DESC, category`;

/** Count a PR once across models, even when it has no recorded sessions. */
export const wasted = (
	days: string,
	repo: string,
) => `SELECT week, repository, model, toBool(grouping(model)) AS all_models,
	uniqExactIf((repository_id,number), NOT landed) AS closed_prs,
	uniqExactIf((repository_id,number), landed) AS merged_prs,
	sumOrNullIf(spend_usd, NOT landed) AS wasted_usd,
	sumOrNullIf(sub_spend_usd, NOT landed) AS sub_wasted_usd,
	sumIf(spend_usd, landed) / nullIf(merged_prs,0) AS merged_per_pr_usd,
	sumOrNullIf(sub_spend_usd, landed) / nullIf(merged_prs,0) AS sub_merged_per_pr_usd,
	toBool(countIf(NOT landed AND NOT spend_usd_complete) = 0) AS wasted_complete,
	toBool(countIf(NOT landed AND NOT sub_spend_usd_complete) = 0) AS sub_wasted_complete,
	toBool(countIf(landed AND NOT spend_usd_complete) = 0) AS merged_complete,
	toBool(countIf(landed AND NOT sub_spend_usd_complete) = 0) AS sub_merged_complete
FROM v_wasted_spend WHERE toDate(ended_at) ${window(days)} AND ${repo}
GROUP BY GROUPING SETS ((week,repository),(week,repository,model))
ORDER BY week DESC, repository, all_models DESC, model`;
/** The all-PR and any-exclusion rows each count a PR once, even with overlapping reasons. */
export const merges = (days: string, repo: string) => `SELECT mode, reason, count() AS prs,
 countIf(mature_7d) AS mature_prs, countIf(mature_7d AND escaped_7d) AS escaped_prs,
 100 * escaped_prs / nullIf(mature_prs,0) AS escape_pct
FROM v_merge_outcomes
ARRAY JOIN arrayConcat(['All PRs'], if(empty(reasons), ['No recorded exclusion'], ['Any exclusion']), reasons) AS reason
WHERE toDate(landed_at) ${window(days)} AND ${repo}
GROUP BY mode, reason ORDER BY mode, reason != 'All PRs', reason != 'Any exclusion', reason`;
