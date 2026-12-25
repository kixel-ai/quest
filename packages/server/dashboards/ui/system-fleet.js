// System: fleet, and each host's drawer.

import { button, chart, duration, e, icon, join, meter, note, num, panel, pct, pill, table, tabs } from "./display.js";
import { age, failRate, fresh, projectLink, stack } from "./shared.js";
import { openSheet } from "./sheet.js";
import { D, hosts, showAllHosts } from "./state.js";

const hardware = (h) => D.work?.findLast((x) => x.h === h.h);

function hostCards() {
	const withHw = hosts.filter((h) => hardware(h) != null);
	if (!withHw.length) return "";
	return join(withHw, (h) => {
		const i = hosts.indexOf(h);
		const history = (D.work ?? []).filter((x) => x.h === h.h);
		const last = hardware(h);
		return `<div class="surface host"><div class="split flow"><h3 class="title">${icon("host", 16)}${e(h.h)}</h3>${pill("Hourly", "gold")}</div>
			<small>Heartbeat ${age(h.x)} · ${num(h.n ?? 0)} sessions · ${num(h.r ?? 0)} reviews</small>
			${join(
				[
					["c", "CPU", "blue"],
					["m", "RAM", "violet"],
					["d", "Disk free", "green"],
				],
				([k, t, c]) =>
					`<div class="row"><small>${t}</small>${meter(k === "d" ? last?.f : last?.[k], c)}<span class="mono right">${k !== "d" ? pct(last?.[k]) : last?.d == null ? "—" : `${Math.round(last.d)} GiB`}</span></div>`,
			)}
			<div class="split"><div class="tinyplot">${chart(
				history.map((a) => a.c),
				"blue",
			)}</div>${button(`host:${i}`, `History ${icon("right", 13)}`, "small blue")}</div></div>`;
	});
}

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
	const cards = hostCards();
	return stack(
		(cards ? `<div class="cards">${cards}</div>` : "") +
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
	const a = (D.work ?? []).filter((x) => x.h === h.h),
		last = a.at(-1);
	openSheet(
		`<b>${e(h.h)}</b>`,
		last
			? `<div class="split"><small>${last.k} cores · last sample ${age(last.x)} ago</small>${pill("Hourly record", "muted")}</div>` +
					join(
						[
							["c", "CPU used", "blue"],
							["m", "Peak memory", "violet"],
							["d", "Free disk · GiB", "green"],
						],
						([k, t, c]) => {
							const f = k === "d" ? num : pct;
							return panel(
								t,
								`<div class="pad"><div style="height:105px">${chart(
									a.map((x) => x[k]),
									c,
									true,
									a.map((x) => x.x.slice(0, 16)),
									f,
								)}</div></div>`,
								`<b>${f(last[k])}</b>`,
							);
						},
					)
			: note(
					(h.x ? `Heartbeat ${age(h.x)} ago` : "No heartbeat") +
						" · " +
						num(h.n ?? 0) +
						" sessions · " +
						num(h.r ?? 0) +
						" reviews in 24h",
				),
	);
}
