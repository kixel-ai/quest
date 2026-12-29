// System: fleet, and each host's drawer.

import { button, duration, e, note, num, panel, pct, pill, table, tabs } from "./display.js";
import { age, failRate, fresh, projectLink, stack } from "./shared.js";
import { openSheet } from "./sheet.js";
import { D, hosts, showAllHosts } from "./state.js";

export function fleetTab() {
	const expectedSet = new Set(D.expected ?? []);
	const visible = hosts.filter((h) => showAllHosts || expectedSet.has(h.h) || fresh(h.x, D.stale));
	const quotaByHost = new Map();
	for (const { h, r, p, x } of D.quota ?? []) {
		const row = quotaByHost.get(h) ?? { x };
		row[r] = p;
		if (x < row.x) row.x = x;
		quotaByHost.set(h, row);
	}
	return stack(
		panel(
			"Fleet health & GitHub rate limits",
			table(
				["Host", "Heartbeat", "Sessions · 24h", "Reviews · 24h", "REST left", "GraphQL left"],
				visible.map((h) => {
					const i = hosts.indexOf(h);
					const q = quotaByHost.get(h.h);
					const isFresh = fresh(h.x, D.stale);
					return [
						button(`host:${i}`, e(h.h), "blue"),
						isFresh
							? pill(age(h.x), "green")
							: pill(h.x ? `Stale · ${age(h.x)}` : "Missing", expectedSet.has(h.h) ? "red" : "muted"),
						num(h.n ?? 0),
						num(h.r ?? 0),
						q?.core != null ? pct(q.core) : "—",
						q?.graphql != null ? pct(q.graphql) : "—",
					];
				}),
			),
			tabs(
				"hosts",
				[
					["active", "Active & Expected"],
					["all", `All (${hosts.length})`],
				],
				showAllHosts ? "all" : "active",
			),
		) +
			(D.cpu?.length
				? panel(
						"Top CPU commands · 7d",
						table(
							["Host", "Repository", "Command", "Runs", "CPU h", "Peak GiB", "Fail %"],
							D.cpu.map((x) => [e(x.h), projectLink(x.r), e(x.c), num(x.n), num(x.t), num(x.m), failRate(x)]),
						),
					)
				: "") +
			(D.waits?.length
				? panel(
						"Top admission waits · 7d",
						table(
							["Host", "Repository", "Task", "Reason", "Waits", "Wall time"],
							D.waits.map((x) => [
								e(x.h),
								projectLink(x.r),
								e(x.c || "Agent"),
								e(x.y || "Unknown"),
								num(x.n),
								duration(x.t),
							]),
						),
					)
				: ""),
	);
}

export function hostSheet(i) {
	const h = hosts[i];
	openSheet(
		`<b>${e(h.h)}</b>`,
		note(
			(h.x ? `Heartbeat ${age(h.x)} ago` : "No heartbeat") +
				" · " +
				num(h.n ?? 0) +
				" sessions · " +
				num(h.r ?? 0) +
				" reviews in 24h",
		),
	);
}
