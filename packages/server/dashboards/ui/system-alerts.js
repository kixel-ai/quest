// System: alerts.

import { count, duration, e, empty, icon, note, num, panel, pct, table, tabs } from "./display.js";
import { age, ntr, prLink, projectLink, stack } from "./shared.js";
import { alertDays, D } from "./state.js";

const ALERT_SOURCES = {
	host: "Host",
	ci: "CI",
	queue: "Merge queue",
	red_suite: "Red suite",
	landing_check: "Landing check",
};
export function alertsTab() {
	const rows = D.alertHealth ?? [];
	const escalated = D.escalations;
	const heads = [
		"Alerts",
		"Deduped",
		"PRs merged",
		"Auto-resolved",
		"Escalated",
		"Discord only",
		"MTTR p50",
		"MTTR p95",
	];
	const cells = (x) => [
		num(x.n),
		x.dd == null ? "—" : `${pct(x.dd)} <small>${num(x.dp)}/${num(x.p)}</small>`,
		`${num(x.pm)} <small>of ${num(x.po)}</small>`,
		`${pct(x.ap)} <small>${num(x.a)}</small>`,
		Number(x.x) ? `<span class="red">${pct(x.xp)}</span> <small>${num(x.x)}</small>` : pct(x.xp),
		ntr(Number(x.f), "gold"),
		duration(x.m == null ? NaN : x.m / 1000),
		duration(x.m95 == null ? NaN : x.m95 / 1000),
	];
	const clip = (x) => `<span class="smooth block" data-tip="${e(x)}">${e(x)}</span>`;
	return stack(
		panel(
			`Active escalations ${escalated?.active ? count(escalated.active) : ""}`,
			!escalated
				? empty("Escalations unavailable.")
				: escalated.active
					? table(
							["Repository", "Source", "Alert", "Reason", "PR", "Escalated"],
							escalated.escalations.map((x) => [
								projectLink(x.repository),
								e([ALERT_SOURCES[x.source], x.host].filter(Boolean).join(" · ")),
								clip(x.title),
								x.reason ? clip(x.reason) : "—",
								x.pr ? prLink(x.repository, x.pr) : "—",
								`${age(x.escalatedAt)} ago`,
							]),
						)
					: `<div class="line green pad divider">${icon("check")} No alert is waiting on a person.</div>`,
		) +
			panel(
				"Alert remediation",
				rows.length
					? table(
							["Window", ...heads],
							rows.filter((x) => !x.s).map((x) => [`${num(x.d)}d`, ...cells(x)]),
						) + note("By when each alert opened. MTTR runs from its first post to its resolution.")
					: empty("No alerts reported in the last 30 days."),
			) +
			(rows.length
				? panel(
						"By source and repository",
						table(
							["Source", "Repository", ...heads],
							rows
								.filter((x) => x.s && Number(x.d) === alertDays)
								.map((x) => [ALERT_SOURCES[x.s], projectLink(x.r), ...cells(x)]),
						),
						tabs(
							"alertDays",
							[1, 7, 30].map((n) => [n, `${n}D`]),
							alertDays,
						),
					)
				: ""),
	);
}
