// One repository.

import { backlogStrip, overviewTrendGrid } from "./backlog.js";
import { duration, e, fmt, github, icon, join, link, num, panel, table } from "./display.js";
import { actionsLink, failRate, grafanaCard, navLink, ntr, priceSwitch, rangeSwitch, stack } from "./shared.js";
import { D } from "./state.js";

function repoSelect(selected) {
	const list = (D.allRepos ?? []).filter((x) => !x.archived || x.r === selected);
	return `<select id="repoSelect" aria-label="Repository">${join(
		list,
		(x) =>
			`<option value="${e(x.r)}" ${x.r === selected ? "selected" : ""}>${e(x.r)}${x.archived ? " · archived" : ""}</option>`,
	)}</select>`;
}
export function project(view) {
	const r = view.repo;
	const quick = join(
		[
			["", "GitHub"],
			["/issues?q=is%3Aopen+is%3Aissue+-label%3Aquest", "Untriaged issues"],
			["/pulls", "PRs"],
			["/actions", "Actions"],
		],
		([path, label]) => link(github(r) + path, label),
	);
	const header = `<div class="split flow"><div class="line flow">${navLink("#projects", "Backlog", "blue")}${icon("chev")}${repoSelect(r)}</div><div class="line flow small">${quick}</div></div>`;
	const controls = `<div class="split flow"><div class="line flow">${rangeSwitch()}${priceSwitch()}</div><small>Complete UTC days</small></div>`;
	const summary = D.repoSummary?.[0];
	const qTimes = D.queueTimes ?? [];
	const queueCharts = qTimes.length
		? `<div class="pair">${join(
				[
					["w", "Merge queue p95 wait", "gold"],
					["b", "Merge queue p95 build", "blue"],
				],
				([k, label, c]) => {
					const vals = qTimes.map((x) => (x[k] == null ? null : x[k] / 1000));
					return grafanaCard({
						title: label,
						headline: duration(vals.findLast(Number.isFinite)),
						series: vals,
						labels: qTimes.map((x) => fmt(x.x)),
						color: c,
						format: duration,
					});
				},
			)}</div>`
		: "";
	return stack(
		header +
			(summary ? backlogStrip([summary]) : "") +
			controls +
			overviewTrendGrid(D.trends ?? [], D.ciTrend ?? [], null) +
			queueCharts +
			panel(
				"CI regressions · 7 days",
				D.ci?.length
					? table(
							["Workflow / job", "Runs", "Failures", "Fail %", "Regressed", "p95 wall", "CPU h"],
							D.ci.map((x) => [
								actionsLink(x),
								num(x.n),
								ntr(x.f, "red"),
								failRate(x),
								ntr(x.b, "gold"),
								duration(x.t == null ? null : x.t / 1000),
								num(x.h),
							]),
						)
					: `<div class="line green pad divider">${icon("check")} No failing or perf-regressed CI jobs in the last 7 days.</div>`,
			),
	);
}
