import { classifyPulls, queueCovered } from "/pipeline.js";
import {
	$,
	e,
	num,
	money,
	pct,
	ratio,
	sum,
	uniq,
	raw,
	slug,
	github,
	link,
	join,
	fmt,
	duration,
	utc,
	stamp,
	day,
	icon,
	mark,
	repo,
	illustration,
	button,
	panel,
	count,
	pill,
	empty,
	note,
	tabs,
	table,
	action,
	meter,
	chart,
	scatter,
} from "/display.js";
const art = illustration();
let D, now, today, dates;
let page = "home",
	range = 7,
	price = "c",
	scope = "",
	sort = "focus",
	direction = 1,
	filter = "",
	limit = 10,
	selected = "",
	qs = "all",
	word = "",
	milestone = null,
	perf = "Fleet",
	analysis = "Writers",
	outcomeGroup = "repo",
	role = "",
	size = "",
	writerAxis = "escape_7d_pct",
	reviewerAxis = "findings_per_pr",
	pipe = "All",
	mode = "table",
	beforeFocus;
const age = (x) => (x ? duration((now - utc(x)) / 1000) : "—");
const fresh = (x, minutes) => x != null && now - utc(x) <= minutes * 60000 && utc(x) <= now;
const hardware = (h) => (fleet.has(h.h) ? h.latest : D.work.findLast((x) => x.h === h.h));
const freshHardware = (h) => h.state === "Live";
const fleet = new Map();
let watching, tick, live;
function observationAge(at) {
	return at == null ? "—" : `<span data-observed="${at}">${duration((Date.now() - at) / 1000)}</span>`;
}
function hostLabel(h) {
	return e(h.label) + (h.latest?.at != null ? " · " + observationAge(h.latest.at) + " ago" : "");
}
function updateFleet() {
	for (const h of hosts) {
		const entry = fleet.get(h.h);
		if (!entry) {
			const record = hardware(h);
			h.label = "Opted out" + (record ? " · hourly " + age(record.x) + " ago" : "");
			continue;
		}
		if (!live) {
			h.label = entry.status;
			continue;
		}
		const points = live.measurements(entry.history, entry.live, D.interval, Date.now());
		const last = points.at(-1);
		if (entry.status === "Renewing" && Date.now() - entry.renewed > 3 * D.interval) entry.status = "Disconnected";
		h.points = points;
		h.series = gaps(points, "c");
		h.latest = last;
		h.state =
			entry.status === "Connected" && entry.live.includes(last?.frame)
				? last.state
				: entry.status === "Connected"
					? "Stale"
					: entry.status;
		h.label = h.state + (entry.historyFailed ? " · History unavailable" : "");
		h.alerts = [...(last?.alerts ?? [])];
		if (last) {
			const prior = points.at(-2);
			if (prior)
				for (const k of ["c", "m"]) {
					const elapsed = last.observed[k] - prior.observed[k];
					if (!(elapsed > 0 && elapsed <= 3 * prior.frame.cadence_ms)) continue;
					const jump = last[k] - prior[k];
					if (Math.abs(jump) >= 30)
						h.alerts.push((k === "c" ? "CPU" : "RAM") + " " + (jump > 0 ? "+" : "") + num(jump) + " pp");
				}
		}
		if (["Missing", "Disconnected", "Unsupported", "Stale"].includes(h.state)) h.alerts.push(h.state);
	}
}
let dirty = false;
function repaint() {
	for (const el of document.querySelectorAll("[data-observed]"))
		el.textContent = duration((Date.now() - Number(el.dataset.observed)) / 1000);
	for (const h of hosts) {
		if (
			(h.state === "Renewing" && Date.now() - fleet.get(h.h).renewed > 3 * D.interval) ||
			(h.latest?.at != null &&
				h.state !== "Stale" &&
				fleet.get(h.h).status === "Connected" &&
				Date.now() - h.latest.at > 3 * D.interval)
		)
			dirty = true;
	}
	if (!dirty) return;
	dirty = false;
	const focus = document.activeElement?.dataset.do;
	updateFleet();
	if ($("fleet")) $("fleet").innerHTML = fleetMini();
	if ($("attention")) $("attention").innerHTML = attention();
	if ($("cards")) $("cards").innerHTML = join(hosts, hostPanel);
	if (focus && !document.activeElement?.dataset.do)
		document.querySelector('[data-do="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
	if ($("hostDetails")) $("hostDetails").innerHTML = details(hosts[+$("hostDetails").dataset.index]);
}
function stopFleet() {
	watching?.abort();
	watching = null;
	clearInterval(tick);
	for (const entry of fleet.values()) entry.status = "Paused";
}
async function watchFleet() {
	if (document.hidden || !D || !D.live.length || !(page === "home" || (page === "perf" && perf === "Fleet")))
		return stopFleet();
	if (watching) return;
	const controller = new AbortController();
	watching = controller;
	try {
		live ??= await import("/live.js");
	} catch (error) {
		if (controller.signal.aborted) return;
		console.error("Live dashboard failed to load", error);
		for (const entry of fleet.values()) entry.status = "Live unavailable · Reload to retry";
		dirty = true;
		repaint();
		return;
	}
	if (controller.signal.aborted) return;
	dirty = true;
	tick = setInterval(repaint, 1000);
	void live.subscribe(
		D.live,
		D.interval,
		(name, status, frame) => {
			const entry = fleet.get(name);
			if (status === "Missing" && entry.status === "Renewing") return;
			if (status === "Renewing") {
				if (entry.status !== "Connected") return;
				entry.renewed = Date.now();
			}
			dirty = true;
			entry.status = status === "Missing" && entry.live.length ? "Disconnected" : status;
			if (frame) entry.live = live.mergeFrames(entry.live, [frame]).slice(-3);
		},
		controller.signal,
	);
}
window.addEventListener("pagehide", stopFleet);
window.addEventListener("pageshow", watchFleet);
function details(h) {
	const last = h.latest;
	if (!last) return note(hostLabel(h));

	return (
		note(hostLabel(h) + " · " + e(last.frame.incarnation) + " · sample " + num(last.frame.sample)) +
		join(
			[
				["c", "CPU", "blue"],
				["m", "RAM", "violet"],
				["d", "Least free · GiB", "green"],
			],
			([k, title, color]) => {
				const series = k === "c" ? h.series : gaps(h.points, k);
				const format = k === "d" ? num : pct;
				return panel(
					title,
					`<div class="pad"><div style="height:105px">${chart(
						series.map((p) => p?.[k]),
						color,
						true,
						series.map((p) => (p?.observed[k] ? new Date(p.observed[k]).toLocaleString() : "")),
						format,
					)}</div></div>`,
					format(last[k]),
				);
			},
		) +
		panel(
			"Sources · latest observation",
			table(
				["Source", "State", "Age", "Measurement"],
				last.sources.map(([kind, id, status, at, epoch, state, metrics]) => [
					e(kind + " / " + id),
					e([status, state].filter(Boolean).join(" · ")),
					observationAge(at),
					Object.entries(metrics)
						.map(([k, v]) => e(k.replace(/([A-Z])/g, " $1")) + " " + num(v))
						.join("<br>") + (epoch ? "<br>Epoch " + e(epoch) : ""),
				]),
			),
		) +
		note(
			"Counters are cumulative within each epoch. CPU uses consecutive observations. Gaps exceed three recording intervals.",
		)
	);
}
function gaps(points, key) {
	return points.flatMap((point, i) => {
		const previous = points[i - 1];
		const at = point.observed[key],
			before = previous?.observed[key];
		if (!at || at === before) return [null];
		return before && (at - before > 3 * previous.frame.cadence_ms || at < before) ? [null, point] : [point];
	});
}
const totalOrUnknown = (items, fn = (x) => x) => (items.some((x) => fn(x) != null) ? sum(items, fn) : null);

const queueLabel = (p) => (p.verified ? num(p.merging) : p.merging ? num(p.merging) + "*" : "—");
const queueNote =
	"* Inferred or partial. A dash means incomplete GitHub or Quest queue coverage. Ready includes PRs with no observed merge in progress.";
const noPlans = "No subscription quota readings yet. Spend estimates use recorded model usage.";
const labels = {
	home: "Overview",
	watch: "Watch",
	book: "Quest log",
	queue: "Pipeline",
	models: "Models",
	perf: "Performance",
	data: "Sources",
	quality: "Quality",
	cost: "Spend",
	activity: "Activity",
};
const status = {
	ready: ["Ready", "gold", "!"],
	active: ["Active", "green", "●"],
	draft: ["Draft", "violet", "◇"],
	pr: ["Ready PR", "blue", "?"],
	merging: ["Merging", "green", "↗"],
	waiting: ["Waiting", "red", "…"],
	blocked: ["Blocked", "muted", "×"],
	scheduled: ["Scheduled", "muted", "◷"],
};
const states = Object.keys(status),
	swatches = {
		ready: "#efbd56",
		active: "#48d7b0",
		draft: "#b7a0fc",
		pr: "#77b9ff",
		merging: "#8be4a7",
		waiting: "#ed8b85",
		blocked: "#536578",
		scheduled: "#8597aa",
	};
const time = (x) => String(x ?? "").slice(0, 10),
	bucket = (a, n = range) => a.filter((x) => time(x.x) >= dates.at(-n) && time(x.x) < today),
	inRepo = (a, r) => a.filter((x) => x.r === r),
	pick = (a, k) => a.filter((x) => x.s === k),
	title = (t) => e(t?.replace(/^\[[A-Z]+\] /, "") || "Untitled"),
	ntr = (n, k = "") =>
		n ? `<span class="${k}">${num(n)}</span>` : `<span class="muted">${n == null ? "—" : "0"}</span>`;
let projects, allQ, allP, allOpen, series, backlog, hosts, issueCount;
function index() {
	const observed = new Set(D.repositories.map((r) => r.r));
	const events = D.traffic.filter((x) => observed.has(x.r));
	allP = classifyPulls(
		D.prs.filter((p) => observed.has(p.r)),
		events,
		D.polls,
		(x) => fresh(x, D.stall),
	);
	const linked = new Map();
	for (const p of allP) {
		const key = p.r + ":" + p.q;
		if (p.q && !linked.has(key)) linked.set(key, p);
	}
	allQ = D.quests
		.filter((q) => q.kind === "quest" && observed.has(q.r))
		.map((q, id) => {
			const pr = linked.get(q.r + ":" + q.p);
			return {
				...q,
				id,
				pr,
				dc: q.dep.length,
				wc: q.waits.length,
				s: pr?.s ?? (q.s === "claimed" ? "active" : q.s),
			};
		});
	hosts = uniq([...D.expected, ...D.live, ...D.beats.map((x) => x.h), ...D.work.map((x) => x.h)]).map((h) => ({
		...D.beats.find((x) => x.h === h),
		h,
	}));
	updateFleet();
	projects = D.repositories
		.map(({ r, archived, seeded, tree, pull }) => {
			const q = inRepo(allQ, r),
				p = inRepo(allP, r),
				c = inRepo(bucket(D.prices), r);
			const issues = inRepo(D.issues, r),
				imports = seeded ? issues.filter((i) => !i.imported).length : null;
			const polls = inRepo(D.polls, r);
			const verified = queueCovered(p, polls, (x) => fresh(x, D.stall));
			return {
				r,
				imports,
				issues,
				total: seeded ? issues.length : null,
				bugs: issues.filter((i) => i.bug).length,
				archived,
				tree,
				pull,
				seeded,
				q,
				p,
				events: inRepo(events, r),
				polls,
				verified,
				drops: p.filter((p) => p.dropped).length,
				draft: pick(p, "draft").length,
				pr: pick(p, "pr").length,
				merging: pick(p, "merging").length,
				waiting: p.filter((x) => x.w).length,
				spend: totalOrUnknown(c, (x) => x[price]),
				merged: sum(inRepo(bucket(D.changes), r), (x) => x.m),
			};
		})
		.sort((a, b) => b.merged - a.merged || b.p.length - a.p.length || b.q.length - a.q.length);
	projects.forEach((v, i) => {
		v.id = i;
		v.focus = -i;
	});
	allOpen = projects.filter((x) => !x.archived);
	issueCount = allOpen.some((x) => x.seeded)
		? num(sum(allOpen, (x) => x.imports)) + (allOpen.some((x) => !x.seeded) ? "+" : "")
		: "—";
	backlog = allOpen.flatMap((x) => x.q);
	if (!selectedProject()) selected = allOpen[0]?.r ?? projects[0]?.r ?? "";
	series = dates.map((x) => {
		const on = (a) => a.filter((b) => time(b.x) === x),
			p = on(D.prices),
			bd = on(D.budget)[0];
		return {
			x,
			merged: D.changes.length ? sum(on(D.changes), (z) => z.m) : null,
			cost: totalOrUnknown(p, (z) => z[price]),
			bugs: D.changes.length || D.quality.length ? on(D.quality).length : null,
			sessions: bd?.n,
			gate: bd?.g,
		};
	});
}
const selectedProject = () => projects.find((p) => p.r === selected);
const order = (a, b) =>
	direction *
	(sort === "name"
		? raw(a.r).localeCompare(raw(b.r))
		: sort === "quests"
			? b.q.length - a.q.length
			: b[sort] - a[sort]);
const activeProjects = () =>
	projects
		.filter((x) =>
			filter === "arch"
				? x.archived
				: !x.archived &&
					(!filter || (filter === "imports" ? x.imports : filter === "waiting" ? x.waiting : x.merging)),
		)
		.filter((x) => raw(x.r).toLowerCase().includes(scope.toLowerCase()))
		.sort(order);
const bar = (q) =>
	`<span class="bar">${join(states, (k) => {
		let n = pick(q, k).length;
		return n ? `<i style="background:${swatches[k]};flex:${n}" data-tip="${status[k][0]} · ${n}"></i>` : "";
	})}</span>`;
const legend = (q = null) =>
	`<div class="key">${join(states, (s) => `<span><i style="background:${swatches[s]}"></i>${status[s][0]}${q ? " " + pick(q, s).length : ""}</span>`)}</div>`;
function trend(cur, prev, bad = false) {
	let delta = prev && cur != null ? Math.round(((cur - prev) / prev) * 100) : null;
	return delta == null
		? '<span class="change muted">No baseline</span>'
		: `<span class="change ${delta === 0 ? "muted" : delta > 0 !== bad ? "green" : "red"}">${delta > 0 ? "↗ +" : delta < 0 ? "↘ −" : ""}${Math.abs(delta)}%</span>`;
}
const dimensions = [
	["merged", "PRs merged", "pr", "green", "activity"],
	["cost", "Est. cost", "cost", "gold", "cost"],
	["bugs", "Escaped bugs", "bug", "red", "quality"],
	["sessions", "Sessions", "watch", "blue", "watch"],
];
const metricValue = (k, n) => (k === "cost" ? money(n) : num(n));
function metrics() {
	return `<section class="surface metrics">${join(dimensions, ([k, name, ic, c, act]) => {
		let points = series.map((x) => x[k]),
			v = totalOrUnknown(points.slice(-range)),
			p = totalOrUnknown(points.slice(-2 * range, -range)),
			label = k === "cost" && price === "a" ? "API value" : name;
		return button(
			"page:" + act,
			`<span class="name"><span class="${c}">${icon(ic, 16)}</span>${label}</span><span class="value">${metricValue(k, v)}</span><span>${trend(v, p, k === "cost" || k === "bugs")}</span><span class="plot">${chart(points, c)}</span>`,
			"metric",
			label +
				" · " +
				metricValue(k, v) +
				" vs " +
				metricValue(k, p) +
				" in the previous " +
				range +
				"d · 14-day trend" +
				(k === "cost" ? " · partial price coverage" : ""),
		);
	})}</section>`;
}
const search = (id, ph, v) =>
	`<label class="input">${icon("search", 14)}<input type="search" id="${id}" aria-label="${ph}" placeholder="${ph}" value="${e(v)}"></label>`;
function select(id, options, v) {
	return `<select id="${id}" aria-label="${id}">${join(options, ([k, n]) => `<option value="${e(k)}" ${k === v ? "selected" : ""}>${e(n)}</option>`)}</select>`;
}
function repositoryTable() {
	if (!projects.length) return empty("No repositories reported by the GitHub App.");
	if (mode === "map") return '<div class="pad">' + milestoneMatrix() + "</div>";
	const rows = activeProjects();
	const heads = [
		["name", "Repository", ""],
		["imports", "Import", ""],
		["draft", "Draft", ""],
		["pr", "Ready", ""],
		["merging", "Merging", ""],
		["quests", "Quests", ""],
		["merged", "Merged", "mobilehide"],
		["spend", price === "c" ? "Est. cost" : "API $", "mobilehide"],
	];
	const html = `<div class="scroller"><table class="rtable"><thead><tr>${join(heads, ([k, name, cl]) => `<th class="${cl}">${button("sort:" + k, name + (sort === k ? (direction === 1 ? " ↓" : " ↑") : ""))}</th>`)}</tr></thead><tbody>${join(
		rows.slice(0, limit),
		(v) => {
			const row = (k, val, desc, cl = "") =>
				button("repo:" + v.id + ":" + k, val, "wide " + cl, raw(v.r) + " · " + desc);
			return `<tr class="rrow" data-do="repo:${v.id}:summary"><td>${button("repo:" + v.id + ":summary", repo(v.r))}</td><td>${row("imports", v.imports ? pill(num(v.imports), "gold") : ntr(v.imports), v.seeded ? v.imports + " to import of " + v.total + " open issues" : "Awaiting issue seed")}</td><td>${row("draft", ntr(v.draft), v.draft + " draft PRs")}</td><td>${row("pr", ntr(v.pr, "blue"), v.pr + " ready PRs without an observed merge in progress")}</td><td>${row("merging", v.merging ? `<span class="green">${queueLabel(v)}</span>` : ntr(v.verified ? 0 : null), v.verified ? "GitHub auto-merge, native queue or Quest queue" : queueNote)}</td><td style="width:22%">${button("log:" + v.id, bar(v.q) + `<span class="num">${v.tree ? num(v.q.length) : "—"}</span>`, "progress", raw(v.r) + " · " + v.q.length + " quests · " + pick(v.q, "ready").length + " ready")}</td><td class="mobilehide">${num(v.merged)}</td><td class="mobilehide">${money(v.spend)}</td></tr>`;
		},
	)}</tbody></table></div>`;
	return (
		(rows.length ? html : empty("No repositories match these filters.")) +
		`<div class="stack pad">${legend()}<div class="split small muted flow"><span>${queueNote}</span>${rows.length > 10 ? button("more", limit === 10 ? "Show all " + rows.length + " " + icon("down", 13) : "Show fewer", "strong") : ""}</div></div>`
	);
}
const priceSwitch = () =>
	tabs(
		"price",
		[
			["c", "Subscription estimate"],
			["a", "API list"],
		],
		price,
	);
function releases() {
	return panel(
		"Releases",
		table(
			["Upstream", "Latest stable", "Consumer", "Input", "Lag"],
			D.releases.map((r) => [
				e(r.upstream_repository),
				link(github(r.upstream_repository) + "/releases/tag/" + encodeURIComponent(r.tag), e(r.tag)),
				e(r.repository),
				e(r.input_name),
				r.current ? pill("Current", "green") : pill(duration(Number(r.lag_seconds)), "gold"),
			]),
		),
	);
}
function overview() {
	const toolbar = `<div class="line flow">${tabs(
		"mode",
		[
			["table", "Status"],
			["map", "Milestones"],
		],
		mode,
	)}${search("repoSearch", "Find a repo", scope)}${select(
		"filter",
		[
			["", "All active"],
			["imports", "Needs import"],
			["waiting", "PR waits"],
			["queue", "Merging"],
			["arch", "Archived"],
		],
		filter,
	)}</div>`;
	return (
		metrics() +
		alertBar() +
		`<div class="two"><div class="stack">${panel("Repositories " + count(allOpen.length), '<div id="matrix">' + repositoryTable() + "</div>", toolbar)}
 ${panel("Daily activity", `<div class="pad divider">${bigChart("merged", "green")}</div>`, button("page:activity", "Details " + icon("right", 14), "muted small"), "homeChart")}${releases()}</div><div class="stack rail"><div id="attention">${attention()}</div>${capacity()}<div id="fleet">${fleetMini()}</div></div></div>`
	);
}
/** The panel a stream's gap affects, so Overview links each gap where its missing data would show. */
const STREAM_PANELS = {
	queue_snapshots: "page:queue",
	queue_events: "page:queue",
	ci_runs: "perf:CI",
	ci_stages: "perf:CI",
	host_gate_runs: "perf:CPU & waits",
	cache_savings: "perf:Caches",
};
const STREAM_TONES = {
	stale: "red",
	"never-seen": "gold",
	partial: "gold",
	quiet: "muted",
	"fresh (empty)": "blue",
	disabled: "muted",
};
function streamStatus(x) {
	return pill(e(x.st === "fresh" ? "Fresh" : x.st[0].toUpperCase() + x.st.slice(1)), STREAM_TONES[x.st] || "green");
}
function quietHosts() {
	return D.expected.filter((name) => !fresh(hosts.find((h) => h.h === name)?.x, D.stale)).length;
}
function attention() {
	const waits = openWaits().length,
		dropped = droppedPRs().length;
	const silent = quietHosts();
	const missing = allOpen.filter((v) => !v.seeded).length;
	// Null when stream health could not be read; the rest of Overview still loads.
	const gaps = D.gaps || [],
		unseen = gaps.filter((x) => x.st === "never-seen");
	const items = [
		...hosts.flatMap((h, i) =>
			h.alerts?.length ? [action("host", "gold", e(h.h), e(h.alerts.join(" · ")), "host:" + i)] : [],
		),
		waits && action("answer", "gold", waits + " PRs with open waits", "Review blockers and handoffs", "inbox"),
		dropped && action("warning", "red", dropped + " open PRs last dropped", "Check queue exit reasons", "dropped"),
		action(
			"inbox",
			"blue",
			issueCount + " issues to import",
			missing
				? missing + (missing === 1 ? " repo" : " repos") + " awaiting issue seed"
				: allOpen.filter((v) => v.imports).length + " repositories · quest-import",
			"imports",
		),
		silent &&
			action(
				"host",
				"red",
				silent + (silent === 1 ? " expected host quiet" : " expected hosts quiet"),
				"Missing or stale heartbeat",
				"perf:Fleet",
			),
		...gaps
			.filter((x) => x.st !== "never-seen")
			.map((x) =>
				action(
					"warning",
					x.st === "stale" ? "red" : "gold",
					e(x.s) + " " + e(x.st),
					e(x.why),
					STREAM_PANELS[x.s] || "page:data",
				),
			),
		D.gaps === null &&
			action("data", "gold", "Stream health unavailable", "Check Sources and the server log", "page:data"),
		unseen.length &&
			action(
				"data",
				"gold",
				unseen.length + (unseen.length === 1 ? " stream never seen" : " streams never seen"),
				e(unseen.map((x) => x.s).join(", ")),
				"page:data",
			),
	].filter(Boolean);
	return panel(icon("bell", 18) + " Needs attention", list(items.join("")));
}
/** Minutes a quota reading stays current: three missed five-minute ticks. */
const PLAN_FRESH = 15;
/** Whether a reading is current, allowing the five minutes a sender's clock may run ahead, as ingest does. */
const planFresh = (x) => x != null && now - utc(x) <= PLAN_FRESH * 60000 && utc(x) <= now + 300000;
const WINDOWS = [
	["five_hour", "5h"],
	["seven_day", "7d"],
	["fable", "Fable"],
];
/** Each seat's pool with its windows' current use: none from a stale reading, zero once a reading's reset has passed. */
function seats() {
	const map = new Map();
	for (const x of D.plans) {
		const key = x.o + "\u0000" + x.a;
		const s = map.get(key) ?? { o: x.o, p: x.p, a: x.a, x: null, m: null, w: {} };
		const reset = x.r != null && utc(x.r) <= now;
		s.w[x.w] = { u: planFresh(x.x) ? (reset ? 0 : x.u) : null, r: reset ? null : x.r };
		if (!s.x || utc(x.x) > utc(s.x)) Object.assign(s, { x: x.x, m: x.m });
		map.set(key, s);
	}
	return [...map.values()].map((s) => {
		// The scoped Fable window limits one model family, never the seat.
		const [limit, top] =
			WINDOWS.slice(0, 2)
				.map(([w]) => [w, s.w[w]])
				.filter(([, v]) => v?.u != null)
				.sort((a, b) => b[1].u - a[1].u)[0] ?? [];
		return { ...s, limit, used: top?.u ?? null, reset: top?.r ?? null, up: top != null && top.u < 100 };
	});
}
const POOLS = { codex: "Codex", claude: "Claude", gemini: "Gemini", antigravity_claude_gpt: "AG Claude/GPT" };
const poolName = (o) => e(POOLS[o] ?? o);
const untilReset = (r) => (r ? duration((utc(r) - now) / 1000) : "—");
function capacity() {
	const all = seats(),
		pools = uniq(all.map((s) => s.o)).sort((a, b) => (POOLS[a] ?? a).localeCompare(POOLS[b] ?? b)),
		end = button("perf:Plans", icon("right"), "muted", "Subscription windows");
	if (!all.length) return panel("Subscriptions", note(noPlans), end);
	return panel(
		"Subscriptions " + count(pools.length),
		`<div class="list">${join(pools, (o) => {
			const here = all.filter((s) => s.o === o),
				up = here.filter((s) => s.up),
				best = up.sort((a, b) => a.used - b.used)[0],
				next = here
					.map((s) => s.reset)
					.filter(Boolean)
					.sort((a, b) => utc(a) - utc(b))[0];
			return button(
				"perf:Plans",
				`<span class="clip">${poolName(o)} <small class="muted">${up.length}/${here.length}</small></span>${meter(best?.used, best?.used >= 80 ? "gold" : "green")}<span class="right mono">${pct(best?.used)}</span><span class="right mono">${untilReset(next)}</span>`,
				"acct",
			);
		})}</div>${note(`Accounts available · lowest limiting use · next reset. Readings over ${PLAN_FRESH} minutes old are unavailable.`)}`,
		end,
	);
}
function plans() {
	const all = seats().sort((a, b) => a.o.localeCompare(b.o) || a.a.localeCompare(b.a));
	if (!all.length) return "";
	return panel(
		"Subscription windows",
		table(
			[
				"Pool",
				"Account",
				...WINDOWS.map(([, name]) => name),
				"Limiting",
				"Next reset",
				"Price / mo",
				"Sample age",
			],
			all.map((s) => [
				poolName(s.o),
				e(s.a),
				...WINDOWS.map(([w]) => pct(s.w[w]?.u)),
				s.limit ? WINDOWS.find(([w]) => w === s.limit)[1] : "—",
				untilReset(s.reset),
				money(s.m),
				planFresh(s.x) ? age(s.x) : pill("Stale · " + age(s.x), "gold"),
			]),
		) +
			note(
				"Latest reading per window. A dash is a stale or missing reading; a window whose reset has passed reads 0%. Fable limits one model family, never the account.",
			),
	);
}
function pools() {
	if (!D.pools.length) return panel("Subscription pools", note(noPlans));
	const rows = bucket(D.pools),
		days = dates.slice(-range);
	return panel(
		"Subscription pools",
		table(
			[
				"Pool",
				"Burn · seat-week %",
				"Trend",
				"Capacity $",
				"Seat $",
				"API value",
				"API $ per $1",
				"Coverage",
				"Gaps",
			],
			uniq(rows.map((x) => x.o))
				.sort()
				.map((o) => {
					const here = rows.filter((x) => x.o === o),
						known = (k) => (here.every((x) => x[k] != null) ? sum(here, (x) => x[k]) : null),
						seat = known("s"),
						api = sum(here, (x) => x.a);
					return [
						poolName(o),
						pct(sum(here, (x) => x.b)),
						`<div class="mini">${chart(
							days.map((d) => here.find((x) => time(x.x) === d)?.b ?? NaN),
							"blue",
						)}</div>`,
						money(known("c")),
						money(seat),
						money(api) + (here.every((x) => x.ok) ? "" : " *"),
						seat ? num(api / seat) : "—",
						pct((100 * sum(here, (x) => x.v)) / range),
						num(sum(here, (x) => x.g) + sum(here, (x) => x.u)),
					];
				}),
		) +
			note(
				"Burn sums each seat's 7-day window use over the period, so three seats each burning 60% read 180%; capacity $ prices it at the seat's weekly rate (monthly / 4.33). Seat $ prorates each monthly price once per seat, split over the pools it supplies by burn. API value is the list price of every session on the pool's harness, whichever account ran it. Coverage counts days without readings as 0%. A dash means an unpriced seat; * incomplete API pricing; gaps count missing ticks and unexplained drops.",
			),
	);
}
function alertBar() {
	const stale = quietHosts();
	return (
		'<div class="heroAlert">' +
		button("inbox", icon("answer", 14) + " " + openWaits().length + " PR waits", "chip gold") +
		button("imports", icon("inbox", 14) + " " + issueCount + " to import", "chip") +
		button(
			"perf:Fleet",
			icon("host", 14) + " " + (stale ? stale + " stale or absent" : hosts.length + " hosts"),
			"chip " + (stale ? "red" : ""),
		) +
		"</div>"
	);
}
function fleetMini() {
	return panel(
		"Hosts " + count(hosts.length),
		`<div class="list"><div class="hostline muted"><small>Host</small><small class="right">CPU</small><small class="right">RAM</small><small class="right">Free GiB</small></div>${join(
			hosts,
			(b, i) => {
				const a = hardware(b);
				return button(
					"host:" + i,
					`<span class="clip">${e(b.h)}</span>${join(["c", "m", "d"], (k) => `<span class="right mono ${freshHardware(b) ? "" : "muted"}">${k === "d" ? num(a?.d) : pct(a?.[k])}</span>`)}<small style="grid-column:1/-1">${hostLabel(b)}</small>`,
					"hostline",
				);
			},
		)}</div>${note("Least free mount · opted-out hosts show hourly records")}`,
		button("perf:Fleet", icon("right"), "muted", "Performance details"),
	);
}
function bigChart(k, c) {
	let values = series.map((a) => a[k]),
		known = values.filter(Number.isFinite),
		labels = dates.map(fmt),
		f = (n) => metricValue(k, n);
	return `<div class="split"><b>${dimensions.find((x) => x[0] === k)?.[1] || "Gate wait · hours"}${k === "cost" && price === "a" ? " · API basis" : ""}</b><small>${f(Math.min(...known))} – ${f(Math.max(...known))} per day</small></div><div class="graph">${chart(values, c, true, labels, f)}</div><div class="axis">${join(
		labels.filter((_, i) => (i % 4 === 0 && i < 12) || i === 13),
		(x) => `<span>${x}</span>`,
	)}</div>`;
}
function chartPair(a, b) {
	return `<div class="pair">${join([a, b], (k) => panel("", `<div class="pad">${bigChart(k, dimensions.find((x) => x[0] === k)?.[3])}</div>`))}</div>`;
}
const prCommand = (r, n) => "pr:" + encodeURIComponent(r) + ":" + n;
function linkPR(r, n) {
	return !n ? "—" : button(prCommand(r, n), "PR " + n, "blue");
}
const buttonRepo = (r) => {
	let p = projects.find((x) => x.r === r);
	return p ? button("repo:" + p.id + ":summary", repo(r)) : repo(r);
};
function prList(ps) {
	return ps.length
		? `<div class="list">${join(ps, (p) => action(p.w ? "answer" : "queue", p.w ? "gold" : status[p.s][1], e(p.t), slug(p.r) + " · PR " + p.n + " · " + (p.w ? p.w + (p.w === 1 ? " wait" : " waits") : p.last ? e(p.last.s) + (p.inferred ? "*" : "") : status[p.s][0]) + " · " + age(p.u), prCommand(p.r, p.n)))}</div>`
		: empty("No open PRs match this view.");
}
const repoSelect = () =>
	select(
		"repoSelect",
		projects.map((x) => [x.r, raw(x.r) + (x.archived ? " · archived" : "")]),
		selected,
	);
function log() {
	let p = selectedProject();
	if (!p) return empty("No repositories reported.");
	if (!p.tree) return empty("No quest tree received for this repository.");
	return `<div class="qgrid">${panel(
		"",
		`<div class="sidelist" style="padding:7px"><div class="tight label">Repositories</div>${join(
			projects.filter((x) => x.q.length),
			(v) =>
				button(
					"log:" + v.id,
					repo(v.r) + `<span class="mono muted">${v.q.length}</span>`,
					"sidebtn " + (v.r === selected ? "on" : ""),
				),
		)}</div>`,
	)}<div class="stack">${panel(repo(selected) + " " + count(p.q.length), `<div class="stack pad divider">${bar(p.q)}${legend(p.q)}</div>`, `<div class="line flow">${search("questWord", "Search quests", word)}${select("qstate", [["all", "All states"], ...states.map((s) => [s, status[s][0]])], qs)}</div>`)}
 <div id="questRows" class="stack">${questRows()}</div></div></div>`;
}
function questRows() {
	const p = selectedProject(),
		ms = uniq(p.q.map((x) => x.m)).sort(sortMilestones);
	return (
		join(ms, (m, i) => {
			const all = p.q.filter((q) => q.m === m),
				list = all
					.filter((q) => (qs === "all" || q.s === qs) && q.t.toLowerCase().includes(word.toLowerCase()))
					.sort((a, b) => states.indexOf(a.s) - states.indexOf(b.s)),
				ready = pick(list, "ready").length;
			const opened = milestone === m || word || qs !== "all",
				shown = opened ? list : list.slice(0, i === 0 ? 6 : 2);
			if (!list.length) return "";
			const history = D.oldest.find((z) => z.r === p.r && z.m === m),
				delta = history?.n != null ? all.length - history.n : null;
			return panel(
				`<span class="gold">${icon("flag", 17)}</span>${mileLabel(p.r, m)} ${count(list.length)}`,
				`<div class="qpixels">${join(list, (q) => button("quest:" + q.id, status[q.s][2], "", status[q.s][0] + " · " + q.t).replace("<button", '<button style="color:' + swatches[q.s] + '"'))}</div>${join(
					shown,
					(q) => {
						const [name, c, marker] = status[q.s];
						return button(
							"quest:" + q.id,
							`${pill(marker + " " + name, c)}<span class="mono" style="color:${{ XS: "#9ba5b4", S: "#4ade80", M: "#4da3ff", L: "#b98cff", XL: "#ff9a3c" }[q.z] || "#aaa"}">${e(q.z || "·")}</span><span class="qdesc">${title(q.t)}</span><small class="tail">${q.pr ? "PR " + q.pr.n : q.s === "blocked" ? q.dc + " dependencies" : q.wc ? q.wc + " waits" : ""}</small><span class="muted">${icon("chev", 13)}</span>`,
							"qr",
						);
					},
				)}${list.length > (i === 0 ? 6 : 2) && !word && qs === "all" ? `<div class="divider tight center">${button("expand:" + i, opened ? "Show fewer" : "Show all " + list.length + " quests", "small blue")}</div>` : ""}`,
				`<div class="line"><small>${delta != null ? (delta > 0 ? "+" : "") + delta + " vs last week" + " · " : ""}${ready} ready · ${pick(list, "blocked").length} blocked</small></div>`,
			);
		}).trim() || empty("No matching quests in this repository.")
	);
}

function mileLabel(r, m) {
	const s = D.quests.find((x) => x.kind === "epic" && x.r === r && x.m === m)?.t;
	const t = s?.toLowerCase().startsWith(m.toLowerCase()) ? s.slice(m.length).replace(/^[\s.:·–-]+/, "") : s;
	return e(m.toUpperCase() || "Ungrouped") + (t ? " · " + e(t) : "");
}
function milestoneMatrix() {
	let rows = activeProjects().filter((v) => v.q.length);
	return stack(
		rows.length
			? join(rows, (v) => {
					const groups = uniq(v.q.map((x) => x.m)).sort(sortMilestones);
					return panel(
						repo(v.r) + " " + count(v.q.length),
						join(groups, (m, i) => {
							let items = v.q.filter((x) => x.m === m);
							return button(
								"jump:" + v.id + ":" + i,
								`<div class="split"><b class="clip">${mileLabel(v.r, m)}</b><span class="mono">${items.length}</span></div>${bar(items)}<div class="key">${join(
									states.filter((s) => pick(items, s).length),
									(s) =>
										`<span><i style="background:${swatches[s]}"></i>${status[s][0]} ${pick(items, s).length}</span>`,
								)}</div>`,
								"lane",
							);
						}),
						button("log:" + v.id, "Quest log " + icon("right", 13), "small muted"),
					);
				}).trim()
			: empty("No quest backlogs matched."),
	);
}
function miniFleet() {
	return `<div class="surface monitor"><div class="split"><b class="title">${icon("host", 16)} Hosts</b><small>${"Last reported CPU / RAM"}</small></div><div class="monitorCells">${join(
		hosts,
		(b, i) => {
			const last = hardware(b);
			return button(
				"host:" + i,
				`<b>${e(b.h)}</b><span class="mono">${last ? num(last.c == null ? null : Math.round(last.c)) + " / " + pct(last.m == null ? null : Math.round(last.m)) : "—"}</span>${meter(last?.c, freshHardware(b) ? "blue" : "muted")}`,
				"monitorCell",
				b.h + " · " + b.label,
			);
		},
	)}</div></div>`;
}
function recent() {
	return panel(
		"Recent sessions",
		table(
			["Repository", "Role", "Model", "Effort", "Host", "Ended", "API value"],
			D.recent.map((x) => [
				repo(x.r),
				e(x.role),
				e(x.model),
				e(x.effort),
				e(x.host),
				age(x.finished),
				money(x.cost),
			]),
		) + note("Last 12 records. A session upload does not establish current thread status."),
	);
}
function sparkruns(row) {
	const items = (D.dailyModel || []).filter((a) => ["m", "r", "e", "z"].every((k) => a[k] === row[k])),
		series = dates.map((x) =>
			sum(
				items.filter((z) => z.x === x),
				(q) => q.n,
			),
		),
		n = sum(series.slice(-7)),
		p = sum(series.slice(0, 7));
	return `<div class="line" data-tip="${n} sessions vs ${p} in prior 7 days"><span class="mini" style="width:78px">${chart(series, "blue")}</span>${num(n)}</div>`;
}
function repotrends(v) {
	const a = dates.map((x) =>
			sum(
				D.changes.filter((z) => z.x === x && z.r === v.r),
				(z) => z.m,
			),
		),
		b = dates.map((x) => D.quality.filter((z) => z.r === v.r && time(z.x) === x).length),
		c = dates.map((x) =>
			sum(
				D.prices.filter((z) => z.r === v.r && z.x === x),
				(z) => z[price],
			),
		);
	return panel(
		"Last 7 complete days",
		table(
			["Metric", "14 days", "7 days", "Change"],
			[
				["Merges", a, "green"],
				["Escapes", b, "red"],
				[price === "c" ? "Est. cost" : "API value", c, "gold"],
			].map(([label, s, k], i) => {
				const cur = sum(s.slice(-7)),
					prev = sum(s.slice(0, 7));
				if (i === 2 && v.spend == null) return [label, "—", "—", "—"];
				return [
					label,
					`<div class="mini">${chart(s, k)}</div>`,
					i === 2 ? money(cur) : num(cur),
					trend(cur, prev, i > 0),
				];
			}),
		),
	);
}

function sortMilestones(a, b) {
	return Number(/^m\d+$/i.test(b)) - Number(/^m\d+$/i.test(a)) || a.localeCompare(b, undefined, { numeric: true });
}

const stack = (x) => `<div class="stack">${x}</div>`,
	notice = (x) => `<div class="notice">${icon("warning", 16)}<span>${x}</span></div>`,
	list = (x) => `<div class="list">${x}</div>`;
const activePRs = () => allOpen.flatMap((v) => v.p),
	openWaits = () =>
		activePRs()
			.filter((x) => x.w)
			.sort((a, b) => utc(b.u) - utc(a.u)),
	droppedPRs = () => activePRs().filter((p) => p.dropped);
const importsList = () =>
	list(
		join(
			allOpen.filter((x) => x.imports || !x.seeded).sort((a, b) => b.imports - a.imports),
			(v) =>
				action(
					"inbox",
					v.seeded ? "gold" : "muted",
					slug(v.r),
					v.seeded ? v.imports + " untriaged · " + v.total + " open" : "Awaiting issue seed",
					"repo:" + v.id + ":imports",
				),
		) || empty("No issues to import in reporting repositories."),
	);
function watch() {
	let groups = [
		["Open PR waits", "gold", openWaits()],
		["Dropped from queue", "red", droppedPRs()],
		["Open drafts", "violet", activePRs().filter((x) => x.d && !x.w)],
	];
	const column = ([k, c, rows]) => {
		const items = rows;
		return stack(
			`<div class="split"><h2 class="title"><span class="dot ${c}"></span>${k} ${count(items.length)}</h2>${items.length > 5 ? button(k === "Open PR waits" ? "inbox" : k === "Open drafts" ? "drafts" : "dropped", "View all", "small muted") : ""}</div>` +
				join(items.slice(0, 5), (p) =>
					button(
						prCommand(p.r, p.n),
						`<div class="split">${repo(p.r)}<small>${age(p.u || p.x)}</small></div><b>${e(p.t)}</b><div class="split"><small>${"PR " + p.n + " · " + (p.w ? p.w + " waits" : e(p.o || "No review yet"))}</small>${icon("chev", 13)}</div>`,
						"slot",
					),
				) +
				(items.length ? "" : empty("Nothing here.")),
		);
	};
	return stack(
		miniFleet() +
			notice("Live T3 Code state is unavailable. Open PR waits and drafts come from GitHub.") +
			`<div class="kanban">${join(groups, column)}</div>${recent()}<div class="pair">${capacity()}${panel("Import inbox", importsList(), pill(issueCount, "gold"))}</div>`,
	);
}
function pipeline() {
	const p = selectedProject();
	if (!p) return empty("No repositories reported.");
	const all = p.p,
		subset = all.filter((x) => pipe === "All" || (pipe === "wait" ? x.w : x.s === pipe)),
		events = p.events;
	const times = dates.slice(-7).map((x) => {
		const rows = D.queueTimes.filter((y) => y.r === p.r && y.x === x);
		const peak = (k) => {
			const series = rows.map((y) => y[k]).filter(Number.isFinite);
			return series.length ? Math.max(...series) : null;
		};
		return { x, w: peak("w"), b: peak("b") };
	});
	const observations = p.polls.map((x) => [
		e(x.base),
		age(x.x),
		fresh(x.x, D.stall) ? num(x.members.length) : "Stale",
		join(x.members, (n) => linkPR(p.r, n) + " ") || "—",
	]);
	return stack(
		(p.verified ? "" : notice(queueNote)) +
			(observations.length
				? panel("Queue polls", table(["Branch", "Age", "Depth", "Members"], observations))
				: "") +
			`<div class="pair">${join(
				[
					["w", "Queue wait", "gold"],
					["b", "Build time", "blue"],
				],
				([k, label, c]) =>
					panel(
						label,
						`<div class="pad"><div class="focusnum">${duration(times.at(-1)?.[k] == null ? null : times.at(-1)[k] / 1000)}</div><div class="graph">${chart(
							times.map((x) => (x[k] == null ? null : x[k] / 1000)),
							c,
							true,
							times.map((x) => fmt(x.x)),
							duration,
						)}</div><div class="axis">${join(times.slice(-7), (x) => `<span>${fmt(x.x)}</span>`)}</div></div>`,
						"<small>Highest p95 by branch · yesterday</small>",
					),
			)}</div>` +
			panel(
				repo(p.r) + " " + count(all.length),
				prList(subset),
				tabs(
					"pipe",
					[
						["All", "All"],
						["draft", "Draft " + p.draft],
						["pr", "Ready " + p.pr],
						["merging", "Merging " + queueLabel(p)],
						["wait", "Waiting " + p.waiting],
					],
					pipe,
				),
			) +
			panel(
				"Queue history",
				events.length
					? table(
							["Pull request", "Last event", "Time ago", "Duration", "Reason"],
							events.map((x) => [
								linkPR(x.r, x.n),
								pill(e(x.s), x.s === "dropped" ? "red" : x.s === "landed" ? "green" : "blue"),
								age(x.x),
								x.ms != null ? duration(x.ms / 1000) : "—",
								`<span class="block smooth" data-tip="${e(x.why)}">${e(x.why || "—")}</span>`,
							]),
						)
					: empty("No recent events captured."),
				"<small>Latest 40 transitions</small>",
			),
	);
}
const WRITER_AXES = [
	["escape_7d_pct", "7-day escapes", pct],
	["escape_28d_pct", "28-day escapes", pct],
	["first_round_findings_per_pr", "Round 1 findings / PR", num],
	["rounds_per_pr", "Review rounds / PR", num],
	["hand_back_pct", "Hand-backs", pct],
	["fall_through_pct", "Fall-throughs", pct],
];
const REVIEWER_AXES = [
	["findings_per_pr", "Findings / PR", num],
	["fixed_per_pr", "Fixed / PR", num],
	["unique_per_pr", "Unique catches / PR", num],
	["missed_per_pr", "Missed bugs / PR", num],
];
/** A cell's PR count, which lists the PRs behind it, marked thin under the threshold. */
const cellCount = (x) =>
	button("cell:" + encodeURIComponent(x.cell), num(x.prs), "chip", "PRs behind this cell") +
	(x.thin ? ` <small class="gold">thin</small>` : "");
const interval = (v, lo, hi, f) => (v == null ? "—" : f(v) + (lo == null ? "" : `<small> ${f(lo)} – ${f(hi)}</small>`));
const escapes = (x, d) =>
	+x["merged_" + d] > 0
		? interval(x[`escape_${d}_pct`], x[`escape_${d}_low_pct`], x[`escape_${d}_high_pct`], pct) +
			`<small> ${num(x["escaped_" + d])} / ${num(x["merged_" + d])}</small>`
		: "—";
/**
 * A routing XY chart of `rows`' cost `xKey` against the picked axis. A cost resting on incomplete pricing is a lower
 * bound, marked in its tip, and one with no priced spend at all is left out rather than plotted as free.
 */
function frontier(rows, axes, axis, key, xKey, completeKey, xLabel, label) {
	const [k, name, f] = axes.find((a) => a[0] === axis) ?? axes[0];
	return `<div class="pad"><div class="split"><b>${e(xLabel)} against ${e(name)}</b>${select(
		key,
		axes.map(([v, n]) => [v, n]),
		k,
	)}</div>${scatter(
		rows.map((x) => ({
			label: label(x) + (x[completeKey] ? "" : " · lower bound"),
			x: x[completeKey] || Number(x[xKey]) > 0 ? x[xKey] : null,
			y: x[k],
			faint: x.thin,
		})),
		money,
		f,
	)}</div>`;
}
function models() {
	const menu = tabs(
			"analysis",
			[
				["Writers", "By model"],
				["Seats", "Reviewer ROI"],
				["Decisions", "Decisions"],
				["Tests", "Experiments"],
				["Coverage", "Coverage"],
				["Trend", "Spend trend"],
			],
			analysis,
		),
		roles = uniq(D.models.map((x) => x.r)).sort();
	const sizes = select("size", [["", "All sizes"], ...["XS", "S", "M", "L", "XL"].map((s) => [s, s])], size);
	let body = "",
		controls = `<div class="line flow">${select("role", [["", "All roles"], ...roles.map((r) => [r, r])], role)}${sizes}</div>`;
	const sized = (rows) => rows.filter((x) => !size || x.size === size);
	if (analysis === "Writers") {
		const items = D.models.filter((x) => (!role || role === x.r) && (!size || x.z === size));
		const writers = sized(D.writers);
		body = stack(
			panel(
				"Model performance " + count(items.length),
				(items.length
					? table(
							[
								"Model",
								"Effort",
								"Role",
								"Size",
								"14d trend · 7d runs",
								"Sessions",
								"Est. cost",
								"API list",
								"Rounds / PR",
								"R1 findings / PR",
								"7d escapes",
							],
							items.map((x) => [
								e(x.m || "Unknown"),
								e(x.e || "—"),
								e(x.r),
								e(x.z || "—"),
								sparkruns(x),
								num(x.n),
								money(x.c),
								money(x.a) + (x.complete ? "" : " *"),
								num(x.l),
								num(x.f),
								x.d > 0 ? `<span class="${x.b > 0 ? "gold" : "green"}">${x.b} / ${x.d}</span>` : "—",
							]),
						)
					: empty("No matching cells.")) +
					note(
						"Lifetime totals · Activity covers 14 complete UTC days. Grouped by model and effort that ran. Escapes use only PRs with seven days of follow-up. Missing denominators stay blank. Subscription estimates exclude unpriced usage. * Partial API pricing.",
					),
				controls,
			) +
				panel(
					"Writer frontier " + count(writers.length),
					frontier(
						writers,
						WRITER_AXES,
						writerAxis,
						"writerAxis",
						"mean_usd",
						"mean_usd_complete",
						"Mean API cost per merged PR",
						(x) => `${x.size ?? "—"} ${x.model} ${x.effort}`,
					) +
						table(
							[
								"Size",
								"Writer",
								"PRs",
								"Mean / merged PR",
								"Median",
								"R1 findings / PR",
								"Rounds / PR",
								"Hand-backs",
								"Fall-throughs",
								"7d escapes",
								"28d escapes",
							],
							writers.map((x) => [
								e(x.size || "—"),
								e(`${x.model} ${x.effort}`) + `<small> ${e(x.harness)}</small>`,
								cellCount(x),
								interval(x.mean_usd, x.mean_low_usd, x.mean_high_usd, money) +
									(x.mean_usd_complete ? "" : " *"),
								money(x.median_usd),
								num(x.first_round_findings_per_pr),
								num(x.rounds_per_pr),
								pct(x.hand_back_pct),
								pct(x.fall_through_pct),
								escapes(x, "7d"),
								escapes(x, "28d"),
							]),
						) +
						note(
							"Lifetime · Each PR counts under the writer with most of its implementing and iterating spend. Cost is API list price with later fixes, with a 95% interval; rates carry 95% Wilson intervals. Escapes count only PRs 7 or 28 days past landing. Hand-backs are PRs whose writer recorded a decision while their body held waits, or whose body holds waits now; fall-throughs are PRs a writing session passed over a routed entry on. The chart leaves out cells missing either value or with no priced spend, and marks lower-bound costs. Thin cells have under 10 PRs. * Partial API pricing.",
						),
				),
		);
	} else if (analysis === "Decisions") {
		body =
			panel(
				"Merge modes and Ask first exclusions · 30 days",
				table(
					["Mode", "Recorded reason", "PRs", "Mature", "Escaped", "7-day escape rate"],
					D.merges.map((x) => [
						e(x.mode),
						e(x.reason),
						num(x.prs),
						num(x.mature_prs),
						num(x.escaped_prs),
						pct(x.escape_pct),
					]),
				) +
					note(
						"Unknown means no matching pick. Reasons overlap. Missing signals do not establish eligibility. Rates count PRs landed at least seven days ago.",
					),
				button("report:merges", "Filter report", "chip"),
			) +
			panel(
				"Decision convergence · 30 days",
				table(
					[
						"Week of",
						"Asker",
						"Model",
						"Rules",
						"Category",
						"Surfaced",
						"Answered",
						"Agreed",
						"Alternate",
						"Override",
						"Unasked",
					],
					D.decisions.map((x) => [
						e(x.week),
						e(x.role + " · " + x.harness),
						e(x.model + " " + x.effort),
						e(x.rules_version),
						x.all_categories ? "<b>All</b>" : e(x.category),
						num(x.surfaced),
						num(x.answered),
						pct(x.agreement_pct),
						pct(x.alternate_pct),
						pct(x.override_pct),
						pct(x.unasked_pct),
					]),
				) +
					note(
						"Weeks start Monday UTC. Outcomes cover answered prompts only. Unasked is the share of all decisions the agent made locally across categories.",
					),
				button("report:decisions", "Filter report", "chip"),
			);
	} else if (analysis === "Seats") {
		const rows = sized(D.reviewers);
		body = panel(
			"Reviewer ROI " + count(rows.length),
			frontier(
				rows,
				REVIEWER_AXES,
				reviewerAxis,
				"reviewerAxis",
				"per_pr_usd",
				"spend_usd_complete",
				"API cost per PR",
				(x) => `${x.size ?? "—"} ${x.model} ${x.effort} ${x.seat}`,
			) +
				table(
					[
						"Model",
						"Effort",
						"Seat",
						"Size",
						"PRs",
						"API / PR",
						"Est. / fix",
						"Findings / PR",
						"Fixed",
						"Refuted",
						"Open · superseded",
						"Wrong approach",
						"Unique catches",
						"Missed bugs",
					],
					rows.map((x) => [
						e(x.model || "Unknown"),
						e(x.effort || "—"),
						e(x.seat),
						e(x.size || "—"),
						cellCount(x),
						money(x.per_pr_usd) + (x.spend_usd_complete ? "" : " *"),
						money(x.sub_per_fix_usd),
						num(x.findings_per_pr),
						pct(x.fixed_pct),
						pct(x.refuted_pct),
						num(x.open_findings) + " · " + num(x.superseded_findings),
						num(x.wrong_approach_prs),
						num(x.unique_catches),
						num(x.missed_bugs),
					]),
				) +
				note(
					"Lifetime · By the model and effort that ran each seat and the PR's quest size. Fixed and refuted rates are of settled findings; open and superseded findings count apart. Wrong approach counts PRs scored 0 to 3; unique catches are fixed findings no other seat raised within 3 lines on a head both reviewed, charted per PR another seat also reviewed; missed bugs escaped later. Findings leave out copies carried into later rounds. Est. / fix is the subscription estimate. Thin cells have under 10 PRs. * Partial API pricing.",
				),
			`<div class="line flow">${sizes}</div>`,
		);
	} else if (analysis === "Tests") {
		const ks = uniq(D.experiments.map((x) => x.cohort));
		body = stack(
			`<div class="cards">${join(ks, (k) => {
				const rows = D.experiments.filter((x) => x.cohort === k),
					arms = rows.filter((x) => x.arm !== "unknown"),
					unknown = rows.find((x) => x.arm === "unknown"),
					n = sum(arms, (x) => x.prs);
				return panel(
					e(k),
					`<div class="pad divider"><div class="stack">${join(arms, (x, i) => {
						const c = i ? "gold" : "blue",
							mature = Number(x.merged_7d),
							target = x.target_prs,
							goal = target === null ? "target share unknown" : `target ${pct((100 * x.share) / 256)}`,
							progress = target === null ? "" : meter(ratio(mature, target), c);
						return `<div><div class="split"><b class="${c}">Arm ${e(x.arm)}</b><span class="mono">${cellCount(x)} PRs · ${pct(ratio(x.prs, n))} · ${goal}</span></div><div style="padding:9px 0">${progress}</div><div class="split"><small>${num(mature)} / ${target === null ? "—" : num(target)} mature · ETA ${x.eta_at ? time(x.eta_at) : "—"}</small><small>${mature > 0 ? escapes(x, "7d") : "No mature PRs"}</small></div><div class="split"><small>${money(x.mean_usd)}${x.mean_usd_complete ? "" : " *"} API / merged PR</small><small>Ran: ${e(x.writers.join(", "))}</small></div></div>`;
					})}</div></div>` + (unknown ? note(`Unknown assignment: ${cellCount(unknown)} recent PRs.`) : ""),
					pill("Observed", "green"),
				);
			})}</div>` +
				(!ks.length ? empty("No PRs assigned to a running A/B yet.") : "") +
				note(
					"Lifetime · Each PR counts under the arm it was assigned, whichever writer ran it; Ran lists the writers that did. Targets come from one design per A/B, sized by its shares, to tell a 10% 7-day escape rate from 15% at 5% significance and 80% power; the ETA is when the target-th merged PR matures at the arm's merge rate over the last 14 days, or since the A/B started. Plan advice counts recorded draws. M splits by Quest build into the earlier 25% and current 75% advised shares. Unidentified builds have no target. Unknown counts quest PRs at the A/B's size from the last 14 days, or since it started, with no assignment on record; some may be ineligible. * Partial API pricing.",
				),
		);
	} else if (analysis === "Coverage") {
		const merged = Number(D.coverage[0]?.merged_prs ?? 0),
			none = D.coverage.find((x) => x.host === "(no sessions)");
		body = panel(
			"Merged PR coverage · 30 days",
			`<div class="pad divider"><div class="split"><b>${num(merged)} merged PRs</b><span class="mono">${pct(ratio(merged - Number(none?.prs ?? 0), merged))} with sessions on record</span></div></div>` +
				table(
					["Host", "PRs", "Share", "Complete", "Lower bound", "Sessions"],
					D.coverage.map((x) => [
						e(x.host),
						num(x.prs),
						pct(x.merged_pct),
						num(x.complete_prs),
						num(x.incomplete_prs),
						num(x.sessions),
					]),
				) +
				note(
					"PRs landed in the last 30 days by each host that uploaded a session on them; a PR several hosts worked on counts under each. Lower bound counts PRs where that host's spend is incomplete.",
				),
		);
	} else {
		let names = uniq(D.shifts.map((x) => x.m)).filter(Boolean),
			rows = names
				.map((m) => {
					const z = D.shifts.filter((x) => x.m === m);
					return {
						m,
						a: sum(z, (x) => x.a),
						s: dates.map((x) =>
							totalOrUnknown(
								z.filter((y) => y.x === x),
								(v) => v[price],
							),
						),
					};
				})
				.sort((a, b) => b.a - a.a);
		body =
			chartPair("cost", "sessions") +
			panel(
				"By model · 14 complete days",
				rows.length
					? table(
							["Model", "Trend", "7 days", "Prior 7 days", "Change"],
							rows.map((x) => {
								let a = totalOrUnknown(x.s.slice(-7)),
									b = totalOrUnknown(x.s.slice(0, 7));
								return [
									e(x.m),
									`<div class="mini">${chart(x.s, "blue")}</div>`,
									money(a),
									money(b),
									trend(a, b, true),
								];
							}),
						)
					: empty("No model spend recorded."),
				priceSwitch(),
			);
	}
	return stack(
		`<div class="split flow">${menu}${button("page:cost", "Spend " + icon("right", 15), "chip")}</div>` + body,
	);
}
function wastedSpend() {
	const prefix = price === "c" ? "sub_" : "";
	const amount = (x, field, flag) => {
		const value = x[prefix + field];
		return money(value) + (value != null && !x[prefix + flag] ? "*" : "");
	};
	return panel(
		"Closed-unmerged wasted spend · 30 days",
		table(
			["Week of", "Repository", "Model", "Closed", "Wasted", "Merged", "Cost / merge"],
			D.wasted
				.filter((x) => x.all_models === (outcomeGroup === "repo"))
				.map((x) => [
					e(x.week),
					e(x.repository),
					x.all_models ? "All" : e(x.model ?? "Unattributed"),
					num(x.closed_prs),
					amount(x, "wasted_usd", "wasted_complete"),
					num(x.merged_prs),
					amount(x, "merged_per_pr_usd", "merged_complete"),
				]),
		) +
			note(
				"Lifetime session spend by week of close or landing (Monday UTC). Repository totals count each PR once. * Partial pricing or missing sessions.",
			),
		'<div class="line flow">' +
			tabs(
				"outcomeGroup",
				[
					["repo", "Repository"],
					["model", "By model"],
				],
				outcomeGroup,
			) +
			button("report:wasted", "Filter report", "chip") +
			"</div>",
	);
}

function pricingGaps(rows, days) {
	const counts = new Map();
	for (const row of rows)
		for (const [reason, n] of Object.entries(row.reasons))
			counts.set(reason, (counts.get(reason) ?? 0) + Number(n));
	if (!counts.size) return "";
	return panel(
		`Incomplete pricing · ${days} days`,
		table(
			["Reason", "Sessions"],
			[...counts].sort((a, b) => b[1] - a[1]).map(([reason, n]) => [e(reason.replaceAll("_", " ")), num(n)]),
		) + note("A session can have several reasons. Unspecified includes older uploads and unread transcript lines."),
	);
}

function budget() {
	const rows = projects.filter((x) => bucket(inRepo(D.prices, x.r)).length).sort((a, b) => b.spend - a.spend),
		tot = bucket(D.prices),
		un = sum(tot, (x) => x.un);
	return stack(
		`<div class="split flow">${priceSwitch()}<small>${sum(tot, (x) => x.i)} incomplete records · ${money(un)} unmapped API value</small></div>` +
			pricingGaps(tot, range) +
			chartPair("cost", "merged") +
			pools() +
			panel(
				"Cost by repository",
				table(
					["Repository", "Estimated", "API value", "Merged", "Cost / merge¹", "Change"],
					rows.map((p) => {
						const series = inRepo(D.prices, p.r),
							here = bucket(series),
							prior = bucket(series, range * 2).filter((x) => !here.includes(x));
						return [
							buttonRepo(p.r),
							here.some((x) => x.c != null) ? money(sum(here, (x) => x.c)) : "—",
							money(sum(here, (x) => x.a)),
							num(p.merged),
							p.merged && p.spend != null ? money(p.spend / p.merged) : "—",
							trend(
								p.spend,
								sum(prior, (x) => x[price]),
								true,
							),
						];
					}),
				) +
					note(
						"¹ Period spend divided by merges for the selected basis. Includes work in progress. Estimates use model multipliers and are not invoices.",
					),
			) +
			wastedSpend() +
			(D.costs.length
				? panel(
						"Most expensive merges · trailing 7 days",
						table(
							["Repository", "PR", "Original", "Later fixes", "Total API"],
							D.costs.map((x) => [
								repo(x.r),
								linkPR(x.r, x.n),
								money(x.a),
								money(x.f),
								money(x.c) + (x.ok ? "" : " *"),
							]),
						) + note("* Incomplete price coverage."),
					)
				: ""),
	);
}
function quality() {
	const bugs = bucket(D.quality),
		groups = uniq(bugs.map((x) => x.r)),
		rows = groups.map((r) => [r, inRepo(bugs, r)]).sort((a, b) => b[1].length - a[1].length);
	return stack(
		chartPair("bugs", "merged") +
			panel(
				"Escapes by repository",
				table(
					["Repository", "Escapes", "People", "Checks", "Reviewers", "Other / unknown"],
					rows.map(([r, a]) => [
						buttonRepo(r),
						a.length,
						...["person", "check", "reviewer"].map((s) => a.filter((x) => x.a === s).length),
						a.filter((x) => !["person", "check", "reviewer"].includes(x.a)).length,
					]),
				),
			) +
			panel(
				"Culprit and fix " + count(bugs.length),
				table(
					["Culprit", "PR", "Found by", "Delay", "Fix repo", "Fix", "Fix API"],
					bugs.map((x) => [
						repo(x.r),
						linkPR(x.r, x.n),
						e(x.a || "Unknown"),
						x.l == null ? "—" : duration(x.l * 86400),
						x.b ? slug(x.b) : "—",
						linkPR(x.b, x.f),
						money(x.c),
					]),
				) + note("Grouped by discovery date. Each row is a breakage. A fix can address multiple breakages."),
			),
	);
}
function activity() {
	return stack(
		chartPair("merged", "bugs") +
			chartPair("cost", "sessions") +
			panel(
				"Daily totals · UTC",
				table(
					["Day", "Merged", "Fix PRs", "Escapes", "Sessions", "Est. cost", "Gate wait"],
					series
						.slice()
						.reverse()
						.map((x) => [
							fmt(x.x),
							x.merged,
							sum(
								D.changes.filter((z) => z.x === x.x),
								(z) => z.f,
							),
							x.bugs,
							num(x.sessions),
							money(
								totalOrUnknown(
									D.prices.filter((z) => z.x === x.x),
									(z) => z.c,
								),
							),
							num(x.gate) + " h",
						]),
				),
			),
	);
}

function hostPanel(h, i) {
	let history = D.work.filter((x) => x.h === h.h),
		last = hardware(h);
	return `<div class="surface host"><div class="split"><h3 class="title">${icon("host", 16)}${e(h.h)}</h3>${pill(hostLabel(h), freshHardware(h) ? "blue" : "gold")}</div>
 ${join(
		[
			["c", "CPU", "blue"],
			["m", "RAM", "violet"],
			["d", "Disk free", "green"],
		],
		([k, t, c]) =>
			`<div class="row"><small>${t}</small>${meter(k === "d" ? last?.f : last?.[k], c)}<span class="mono right">${k !== "d" ? pct(last?.[k]) : last?.d == null ? "—" : Math.round(last.d) + " GiB"}</span></div>`,
 )}
 <div class="split">${
		last
			? `<div class="tinyplot">${chart(h.series?.map((p) => p?.c) ?? history.map((a) => a.c), "blue")}</div>`
			: "<small>No CPU series</small>"
 }${button("host:" + i, "History " + icon("right", 13), "small blue")}</div></div>`;
}
function performancePage() {
	let menu = tabs(
			"perf",
			["Fleet", "Plans", "CI", "Caches", "CPU & waits"].map((k) => [k, k]),
			perf,
		),
		body = "";
	if (perf === "Fleet")
		body =
			notice("Live hardware ages independently of sender heartbeats. Opted-out hosts show hourly records.") +
			`<div id="cards" class="cards">${join(hosts, hostPanel)}</div>` +
			panel(
				"Host coverage",
				table(
					[
						"Host",
						"Heartbeat",
						"Last hourly record",
						"Sessions · 24h",
						"Reviews · 24h",
						"Last gates",
						"Queued",
					],
					hosts.map((h) => {
						const l = D.work.findLast((x) => x.h === h.h);
						return [
							e(h.h),
							fresh(h.x, D.stale) ? age(h.x) : pill(h.x ? "Stale · " + age(h.x) : "Missing", "gold"),
							age(l?.x),
							num(h.n),
							num(h.r),
							num(l?.g),
							num(l?.q),
						];
					}),
				) + note("Memory is peak usage for the sampled hour."),
			);
	if (perf === "Plans")
		body =
			capacity() +
			plans() +
			(D.quota.length
				? panel(
						"GitHub rate limits",
						table(
							["Host", "Resource", "Headroom", "Sample age"],
							D.quota.map((x) => [e(x.h), e(x.r), pct(x.p), age(x.x)]),
						),
					)
				: "");
	if (perf === "CI")
		body =
			panel(
				"CI regressions · 7 days",
				table(
					["Repository", "Workflow / job", "Runs", "Failures", "Flagged", "p95 wall", "CPU h", "Nix builds"],
					D.ci.map((x) => [
						buttonRepo(x.r),
						e([x.w, x.j].filter(Boolean).join(" / ")),
						num(x.n),
						ntr(x.f, "red"),
						ntr(x.b, "gold"),
						duration(x.t == null ? null : x.t / 1000),
						num(x.h),
						num(x.p),
					]),
				) +
					note(
						"Flagged by ClickHouse against earlier successful runs. A dash means no measurement. Top job groups by flagged runs.",
					),
			) +
			panel(
				"Benchmark changes",
				D.benchmark.length
					? table(
							["Repo", "Benchmark", "Metric", "Value", "Change"],
							D.benchmark.map((x) => [
								repo(x.r),
								`<span class="smooth block" data-tip="${e(x.t)}">${e(x.t)}</span>`,
								e(x.m),
								num(x.v) + " " + e(x.u),
								pill((x.b > 0 ? "+" : "") + pct(x.b), "gold"),
							]),
						) +
							note(
								"Largest absolute changes · verify the metric direction and sample before treating a change as a regression.",
							)
					: empty("No comparable observations."),
			) +
			panel(
				"Flaky tests",
				D.flakes.length
					? table(
							["Repo", "Test", "Runs"],
							D.flakes.map((x) => [repo(x.r), e(x.t), x.n]),
						)
					: empty("No flagged tests in this sample. Coverage depends on JUnit reports."),
			);
	if (perf === "Caches")
		body =
			`<div class="pair">${join(["mbx", "tasks"], (k) => {
				let xs = D.cacheTrend.filter((x) => x.k === k),
					h = k === "mbx" ? "h" : "a",
					m = k === "mbx" ? "m" : "b",
					hits = sum(xs, (x) => x[h]),
					n = hits + sum(xs, (x) => x[m]),
					val = ratio(hits, n),
					ds = uniq(xs.map((x) => time(x.x)));
				if (!n)
					return panel(
						k === "mbx" ? "mbx · server lookups" : "Task cache · host reports",
						empty("No lookups reported."),
					);
				return panel(
					k === "mbx" ? "mbx · server lookups" : "Task cache · host reports",
					`<div class="pad"><div class="focusnum">${pct(val)}</div><p class="sub">${num(hits)} hits / ${num(n)} lookups</p><div class="graph">${chart(
						xs.map((x) => ratio(x[h], Number(x[h]) + Number(x[m]))),
						k === "mbx" ? "gold" : "green",
						true,
						xs.map((x) => x.x.slice(0, 16)),
						pct,
					)}</div><div class="axis"><span>${fmt(ds[0])}</span><span>${fmt(ds.at(-1))}</span></div></div>` +
						note(
							k === "mbx"
								? "Observed hourly buckets only. Local hits and bypasses are not measured."
								: "Reported hit and miss counts. Skips are excluded.",
						),
					"<small>Last bucket · " + age(xs.at(-1)?.x) + "</small>",
				);
			})}</div>` +
			(D.cacheMore.length
				? panel(
						"Cache counters · 7 days",
						table(
							["Cache", "Counter", "Count"],
							D.cacheMore.map((x) => [e(x.k), e(x.c), num(x.n)]),
						),
					)
				: "") +
			panel(
				"Remote task cache",
				D.ratios.length
					? table(
							["Repo", "Task", "Hits", "Lookups"],
							D.ratios.map((x) => [repo(x.r), e(x.k), x.h, x.n]),
						)
					: empty("No authenticated remote lookup samples."),
			);
	if (perf === "CPU & waits")
		body =
			panel(
				"CPU consumed · 7 days",
				table(
					["Host", "Repository", "Command", "Runs", "CPU h", "Peak GiB", "Failed"],
					D.cpu.map((x) => [e(x.h), slug(x.r), e(x.c), num(x.n), num(x.t), num(x.m), num(x.f)]),
				),
			) +
			panel(
				"Time waiting for admission · 7 days",
				table(
					["Host", "Repository", "Task", "Reason", "Waits", "Wall time"],
					D.waits.map((x) => [
						e(x.h),
						slug(x.r),
						e(x.c || "Agent"),
						e(x.y || "Unknown"),
						num(x.n),
						duration(x.t),
					]),
				),
			);
	return stack(
		`<div class="split flow">${menu}${button("page:data", "Source health " + icon("right", 14), "muted small")}</div>` +
			body,
	);
}
function catalog(query = "") {
	const groups = {
		"Quests & PRs": "quest|burndown|milestone|claim|open_pr|pull|landed|pr_lifecycle",
		"Models & spend": "session|model|spend|subscription|decisions|transcript|pr_cost|pr_benchmark",
		"Review & quality": "review|dispute|breakage|finding|bug|escape|culprit|rules|merges",
		"Pipeline & CI": "queue|benchmark|flake|ci_|junit",
		Performance: "host|quota|shell|cache|heartbeat|otel",
		"Identity & coverage": ".",
	};
	let all = Object.keys(D.schema ?? {}).filter((s) =>
		[s, ...D.schema[s]].some((s) => s.toLowerCase().includes(query.toLowerCase())),
	);
	return join(Object.entries(groups), ([k, re]) => {
		let items = all.filter((s) => new RegExp(re).test(s));
		all = all.filter((s) => !items.includes(s));
		return !items.length
			? ""
			: `<details class="surface pad" ${query ? "open" : ""}><summary>${k} ${count(items.length)}</summary><div class="line flow">${join(items, (s) => button("schema:" + s, e(s), "mono chip"))}</div></details>`;
	});
}
function sources() {
	return stack(
		`<div class="pair">${panel(
			"Ingestion",
			table(
				["Stream", "Status", "Records", "Observed", "Arrived"],
				D.events
					.map((x) => [
						e(x.s),
						streamStatus(x) + (x.why ? "<small>" + e(x.why) + "</small>" : ""),
						num(x.n) + (x.z == null ? "" : " · " + num(x.c) + "/" + num(x.z) + " staged"),
						x.o ? age(x.o) : "—",
						x.t ? age(x.t) : pill("No rows", "gold"),
					])
					.concat(
						D.counts.map((x) => [
							e(x.k),
							"",
							num(x.n) + " *",
							"—",
							x.x ? age(x.x) : pill("No rows", "gold"),
						]),
					),
			) +
				note(
					"7 days · * all records · repository count is current. Observed is when the source took the data; a late upload of old data arrives without freshening it. Quiet streams saw no work; empty polls found nothing queued. Staged counts CI jobs that sent stage resources. Task cache uses the hour of the latest requests.",
				),
		)}
 ${stack(
		panel(
			"Coverage",
			list(
				join(
					[
						[
							"inbox",
							"Imports",
							allOpen.filter((v) => v.seeded).length +
								" of " +
								allOpen.length +
								" active repositories seeded. Counts exclude the quest label.",
							"imports",
						],
						["queue", "Queue", queueNote, "page:queue"],
						[
							"cost",
							"Cost",
							"Subscription equivalents and API value. Incomplete costs remain partial.",
							"page:cost",
						],
						[
							"clock",
							"Hosts & plans",
							D.plans.length
								? `Quota readings from ${uniq(D.plans.map((x) => x.p + "/" + x.a)).length} subscription seats. GitHub rate limits per host.`
								: noPlans,
							"perf:Plans",
						],
						[
							"models",
							"Experiments",
							"Assigned writer and plan-advice arms. Recent PRs without one show as unknown.",
							"analysis:Tests",
						],
					],
					([ic, t, s, a]) => action(ic, "blue", t, s, a),
				),
			),
		) +
			panel(
				"Dates and scope",
				note(
					"Trends cover complete UTC days, including unassigned spend and archived work. Current status uses the GitHub App inventory. A fresh page can still contain old source data.",
				),
			),
 )}</div>` +
			pricingGaps(bucket(D.prices, 7), 7) +
			panel(
				"Supporting reports " + count(D.reports.length),
				`<div class="line flow pad divider">${join(D.reports, (r) => button("report:" + r.id, e(r.title), "chip", r.description || r.title))}</div>`,
			) +
			`<div class="split flow"><h2>ClickHouse catalog ${count(D.catalog.length)}</h2>${search("sourceSearch", "Find a table or column", "")}</div><div id="catalog" class="stack">${catalog()}</div>`,
	);
}

function showReport(id) {
	const report = D.reports.find((x) => x.id === id);
	const choices = {
		days: ["1", "7", "30"],
		dimension: ["repository", "role", "harness", "model", "effort", "host"],
		lookups: ["authenticated", "all"],
	};
	const controls = join(report.filters, (key) => {
		const options = choices[key];
		const field = options
			? select(
					key,
					options.map((x) => [x, x]),
					D.defaults[key],
				)
			: `<label class="input"><input id="${key}" placeholder="All" value="${e(key === "repo" && report.filters.includes("pr") ? selected : "")}" ${key === "pr" ? 'type="number" required min="1"' : ""}></label>`;
		return `<label class="stack">${key}${field}</label>`;
	});
	openSheet(
		e(report.title),
		`<p class="muted">${e(report.description)}</p><form id="filters" class="line flow">${controls}<button class="chip">Run report</button></form><div id="result"></div>`,
	);
	const result = $("result");
	result.closest(".sheet").classList.add("report");
	const run = reportPages(
		result,
		id,
		() => {
			const params = new URLSearchParams();
			for (const key of report.filters) params.set(key, $(key).value);
			return params;
		},
		(rows) => {
			const cols = Object.keys(rows[0] || {});
			const cell = (key, x) =>
				x == null
					? "—"
					: key === "repository"
						? slug(x)
						: typeof x === "number"
							? num(x)
							: e(typeof x === "object" ? JSON.stringify(x) : x);
			return table(
				cols.map((k) => e(k.replaceAll("_", " "))),
				rows.map((row) =>
					cols.map((k) =>
						k === "number" && row.repository ? linkPR(row.repository, row.number) : cell(k, row[k]),
					),
				),
			);
		},
	);
	$("filters").onsubmit = (ev) => {
		ev.preventDefault();
		void run();
	};
	if (!report.filters.includes("pr")) void run();
}
/** The PRs behind a writer, reviewer or A/B cell, across every repository. */
function cellSheet(cell) {
	openSheet(`PRs behind <span class="mono">${e(cell)}</span>`, `<div id="result"></div>`);
	void reportPages(
		$("result"),
		"cellPulls",
		() => new URLSearchParams({ cell }),
		(rows) =>
			table(
				["Repository", "PR", "Title", "Landed", "Spend"],
				rows.map((x) => [
					slug(x.repository),
					linkPR(x.repository, x.number),
					e(x.title || "—"),
					time(x.landed_at) || "—",
					money(x.spend_usd),
				]),
			),
	)();
}
function reportPages(result, id, filters, renderRows) {
	let seq = 0;
	const run = async (offset = 0) => {
		const request = ++seq;
		const params = filters();
		params.set("offset", offset);
		result.innerHTML = note("Loading…");
		try {
			const { rows, more } = await fetchData("/reports/" + id + "?" + params);
			if (request !== seq) return;
			result.innerHTML =
				renderRows(rows) +
				(!offset && !more
					? ""
					: `<div class="split pad">${offset ? '<button id="prev">← Previous</button>' : ""}<small>${rows.length ? num(offset + 1) + " – " + num(offset + rows.length) : ""}</small>${more ? '<button id="next">Next →</button>' : ""}</div>`);
			result.querySelector("#prev")?.addEventListener("click", () => run(offset - 100));
			result.querySelector("#next")?.addEventListener("click", () => run(offset + 100));
		} catch {
			if (request === seq) result.innerHTML = notice("Report unavailable. Check the filters and retry.");
		}
	};
	return run;
}
function other() {
	return { watch, queue: pipeline, perf: performancePage, data: sources, cost: budget, models, quality, activity }[
		page
	]();
}

let asOf,
	requestId = 0,
	timer;
const cache = new Map();
async function fetchData(url) {
	const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(25000) });
	if (!response.ok) throw new Error("HTTP " + response.status);
	return response.json();
}
async function fetchPage(key, force) {
	const cached = cache.get(key);
	if (!force && cached && Date.now() - cached.loaded < 60000) return cached;
	const result = await fetchData("/dashboard/" + key);
	const entry = { ...result, loaded: Date.now() };
	if (!cache.has(key) || cache.get(key).at <= result.at) cache.set(key, entry);
	return entry;
}
function schedule() {
	clearTimeout(timer);
	if (!document.hidden) timer = setTimeout(() => refresh(true), 60000);
}
async function refresh(force = false, jump) {
	const id = ++requestId;
	clearTimeout(timer);
	// A sheet's drill-down indices and keyboard focus refer to one snapshot.
	if ($("drawer").classList.contains("open") || document.hidden) {
		schedule();
		return;
	}
	const detail =
		page === "perf"
			? perf === "Fleet"
				? null
				: perf === "CPU & waits"
					? "commands"
					: perf
			: ["queue", "models", "data", "watch", "cost", "book"].includes(page)
				? page
				: null;
	const status = $("status");
	status.innerHTML = force && D ? "" : note("Updating…");
	try {
		const [base, extra, recorded] = await Promise.all([
			fetchPage("overview", force),
			detail ? fetchPage(detail, force) : null,
			page === "home" || page === "perf" || page === "watch"
				? fetchData("/dashboard/hosts").catch(() => null)
				: undefined,
		]);
		if (id !== requestId) return;
		if ($("drawer").classList.contains("open")) {
			status.innerHTML = "";
			return;
		}
		if (JSON.stringify(D?.live) !== JSON.stringify(base.hosts)) {
			stopFleet();
			fleet.clear();
		}
		D = { ...base.data, ...extra?.data, live: base.hosts, interval: base.interval };
		for (const name of D.live) {
			const entry = fleet.get(name) ?? { history: [], live: [], status: "Connecting" };
			if (recorded !== undefined) entry.historyFailed = !recorded;
			if (recorded) entry.history = recorded.filter((r) => r.host === name);
			fleet.set(name, entry);
		}
		void watchFleet();
		if (D.catalog) D.schema = Object.fromEntries(D.catalog.map((x) => [x.name, x.fields]));
		asOf = Math.min(base.at, extra?.at ?? Infinity);
		now = Date.now();
		today = stamp(now);
		dates = Array.from({ length: 14 }, (_, i) => stamp(now - (14 - i) * day));
		const active = document.activeElement,
			focus = active?.id,
			caret = active?.selectionStart;
		const query = $("sourceSearch")?.value;
		status.innerHTML = "";
		render();
		if (query && $("sourceSearch")) {
			$("sourceSearch").value = query;
			$("catalog").innerHTML = catalog(query);
		}
		if (focus && $(focus)) {
			$(focus).focus({ preventScroll: true });
			if (caret != null) $(focus).setSelectionRange(caret, caret);
		}
		if (jump != null) $("questRows")?.children[jump]?.scrollIntoView({ block: "start" });
	} catch (error) {
		if (id !== requestId) return;
		console.error("Dashboard update failed", error);
		status.innerHTML = notice(
			"Update failed. " +
				(asOf ? "Last successful read " + new Date(asOf).toLocaleString() + ". " : "") +
				button("refresh", "Retry", "chip") +
				" " +
				link("/", "Sign in again"),
		);
	} finally {
		if (id === requestId) schedule();
	}
}
document.addEventListener("visibilitychange", () => {
	if (document.hidden) {
		clearTimeout(timer);
		stopFleet();
	} else {
		void watchFleet();
		void refresh(true);
	}
});
function handleNav(target, jump) {
	page = target;
	window.scrollTo(0, 0);
	void refresh(false, jump);
}
function render() {
	index();
	const buttons = ["home", "watch", "book", "queue", "models", "perf"],
		active = ["activity", "quality", "cost"].includes(page) ? "home" : page;
	const sub = {
		home:
			range === 7
				? fmt(dates.at(-7)) + " – " + fmt(dates.at(-1)) + " UTC · vs prior week"
				: fmt(dates.at(-1)) + " UTC · vs previous day",
		book: num(backlog.length) + " quests · " + allOpen.filter((v) => v.q.length).length + " active repositories",
		watch: "PR handoffs and recent activity",
		models: "Model, effort, role and experiment",
		perf: "Capacity, CI and cache health",
		queue: "Open pull requests and recorded queue activity",
		cost: "Partial pricing · USD",
		quality: "Breakages found after merge",
		data: "Coverage, freshness and detailed reports",
		activity: "14 complete days · UTC",
	};
	$("app").innerHTML =
		`<header class="topline"><div class="top">${button("page:home", mark + "Quest", "logo")}<nav>${join(buttons, (k) => button("page:" + k, icon(k) + labels[k], active === k ? "on" : ""))}</nav><div class="line">${button("refresh", icon("clock", 14) + " " + new Date(asOf).toISOString().slice(11, 16) + " UTC", "muted small", "Refresh now · refreshes every minute")}${button("page:data", icon("data", 17), "iconBtn", "Data sources and freshness")}</div></div></header>
 <main class="shell"><div class="mast">${art}<div><h1>${labels[page]}</h1><p class="sub">${sub[page]}</p></div><div class="rangebox">${
		["home", "cost", "quality"].includes(page)
			? tabs(
					"range",
					[
						[1, "1D"],
						[7, "7D"],
					],
					range,
				)
			: ["book", "queue"].includes(page)
				? repoSelect()
				: ""
 }</div></div><div class="bodyContent">${page === "home" ? overview() : page === "book" ? log() : other()}</div>
 <footer><span>Updated ${new Date(asOf).toISOString().slice(0, 16).replace("T", " ")} UTC · ${page === "home" ? "14-day trends · " + (price === "a" ? "API list prices" : "partial subscription estimates") : ""}</span>${button("page:data", "Data sources " + icon("right", 13))}</footer></main>`;
}

function closeSheet() {
	$("drawer").className = "";
	$("drawer").innerHTML = "";
	$("app").inert = false;
	document.body.style.overflow = "";
	if (beforeFocus?.isConnected) beforeFocus.focus({ preventScroll: true });
	beforeFocus = null;
}
function openSheet(t, content) {
	const drawer = $("drawer");
	if (!drawer.classList.contains("open")) beforeFocus = document.activeElement;
	drawer.className = "open";
	drawer.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Details"><div class="split"><span class="title">${t}</span>${button("close", icon("close", 19), "iconBtn", "Close details")}</div>${content}</div>`;
	$("app").inert = true;
	document.body.style.overflow = "hidden";
	drawer.querySelector("button").focus({ preventScroll: true });
}
function repoSheet(v, kind) {
	const { r, q, p, imports, total, bugs, events, id } = v;
	const fields = {
		summary: "All PRs",
		draft: "Drafts",
		pr: "Ready PRs",
		merging: "Merging PRs",
		imports: "Open issues",
	};
	const issues = !v.seeded
		? note(
				"No complete issue listing. " +
					link(github(r) + "/issues?q=is%3Aissue%20is%3Aopen%20-label%3Aquest", "Check issues on GitHub"),
			)
		: `<div class="stack pad divider"><div class="split"><span>To import</span>${pill(imports + " / " + total, "gold")}</div><div class="split"><small>Already labeled quest</small><b>${total - imports}</b></div><div class="split"><small>Bug label</small><b>${bugs}</b></div>${imports ? `<div class="split"><code class="gold">quest-import</code>${link(github(r) + "/issues?q=is%3Aissue%20is%3Aopen%20-label%3Aquest", "View untriaged")}</div>` : empty("All open issues have the quest label.")}${join(
				v.issues.filter((i) => !i.imported),
				(i) => link(github(r) + "/issues/" + i.n, "#" + i.n + " · " + e(i.t)),
			)}</div>`;
	const details = panel(
		"Quest log " + (v.tree ? count(q.length) : ""),
		v.tree
			? `<div class="stack pad divider">${bar(q) + legend(q)}<small>Last push · ${age(v.tree)}</small></div>`
			: note("No quest tree received."),
		button("log:" + id, "View milestones " + icon("right", 14), "blue small"),
	);
	const pulls = panel(
		fields[kind],
		note(
			(v.pull ? "Last PR update · " + age(v.pull) : "No PR updates received") +
				" · " +
				link(github(r) + "/pulls", "Check GitHub"),
		) +
			(kind === "merging" && !v.verified ? note(queueNote) : "") +
			prList(kind === "summary" ? p : p.filter((x) => x.s === kind)),
		button("pipeRepo:" + id, "Pipeline " + icon("right", 14), "small blue"),
	);
	openSheet(
		repo(r),
		kind === "imports"
			? panel("Open issues", issues) + details
			: details +
					(kind === "summary" ? panel("Issues", issues) + repotrends(v) : "") +
					pulls +
					(events.length
						? panel(
								"Recent queue transitions",
								table(
									["PR", "Event", "Age"],
									events.slice(0, 6).map((x) => [linkPR(r, x.n), e(x.s), age(x.x)]),
								),
							)
						: ""),
	);
}
function showPR(r, n) {
	const p = allP.find((x) => x.r === r && x.n === n);
	const q = p && allQ.find((x) => x.pr === p);
	const ev = D.traffic.filter((x) => x.r === r && x.n === n);
	openSheet(
		repo(r) + " · PR " + n,
		`<div class="split">${p ? pill(p.last ? e(p.last.s) + (p.inferred ? "*" : "") : status[p.s][0], status[p.s][1]) : ""}${r.includes(" ") ? "" : link(github(r) + "/pull/" + n, "Open on GitHub")}</div>` +
			`<h2 id="prTitle">${e(p?.t)}</h2><div id="prSummary" class="stack">${note("Loading…")}</div>` +
			(p
				? panel(
						"Status",
						`<div class="stack pad divider"><div class="split"><small>Review</small>${e(p.o || "Not reported")}</div><div class="split"><small>Open waits</small>${p.w}</div>${join(p.waits, (w) => "<p>" + e(w) + "</p>")}<div class="split"><small>Updated</small>${age(p.u)} ago</div>${p.w ? link(github(p.r) + "/pull/" + p.n, "Read waiting items on GitHub") : ""}</div>`,
					)
				: "") +
			panel("Timeline · UTC", '<div id="prEvents"></div>') +
			(q
				? panel("Quest", list(action("book", "gold", title(q.t), e(q.m) + " · " + e(q.z), "quest:" + q.id)))
				: "") +
			(ev.length
				? panel(
						"Queue history",
						list(
							join(
								ev.slice(0, 20),
								(x) =>
									`<div class="trace"><div class="split"><b>${e(x.s)}</b><small>${age(x.x)} ago</small></div>${x.why ? `<p class="muted">${e(x.why)}</p>` : ""}</div>`,
							),
						),
					)
				: ""),
	);

	const filters = () => new URLSearchParams({ repo: r, pr: n });
	const summary = $("prSummary"),
		heading = $("prTitle");
	const ms = (x) => (x == null ? "—" : x < 1000 ? num(x) + " ms" : duration(x / 1000));
	const metrics = (values) => table(["Measure", "Value"], Object.entries(values));
	void Promise.all(["prLifecycle", "prWaits", "prSpend"].map((id) => fetchData("/reports/" + id + "?" + filters())))
		.then(([life, waits, spend]) => {
			const a = life.rows[0],
				w = waits.rows[0],
				c = spend.rows[0];
			if (a) heading.textContent = a.title;
			const cost = (key) => (c[key + "_complete"] === false ? "≥ " : "") + money(c[key]);
			summary.innerHTML =
				(a && w
					? panel(
							"Lifecycle",
							metrics({
								Total: ms(w.total_ms),
								Claim: ms(a.claim_ms),
								Implementation: ms(a.implement_ms),
								"Review window": ms(a.review_ms),
								"Review active": ms(a.review_active_ms),
								"Review gaps": ms(a.review_gap_ms),
								"Reviewer sessions (sum)": ms(a.review_session_ms),
								"Post-review": ms(a.post_review_ms),
								"Merge queue": ms(a.queue_ms),
							}),
						) +
						panel(
							"Overlapping time",
							metrics({
								Iteration: ms(w.iterate_ms),
								Decisions: ms(w.decision_wait_ms),
								"Person waits": ms(w.person_wait_ms),
								"Queue waits": ms(w.queue_wait_ms),
							}),
						)
					: note("No lifecycle recorded.")) +
				(c
					? panel(
							"Lifetime API cost",
							metrics({ PR: cost("spend_usd"), Fixes: cost("fix_usd"), Total: cost("total_usd") }),
						)
					: note("No cost recorded."));
		})
		.catch(() => {
			summary.innerHTML = notice("PR summary unavailable.");
		});
	const run = reportPages($("prEvents"), "prTimeline", filters, (rows) =>
		rows.length
			? list(
					join(
						rows,
						(x) =>
							`<div class="trace"><div class="split"><b>${e(x.kind)} · ${e(x.status)}</b><small>${ms(x.duration_ms)}</small></div><small>${e(x.at)}${x.end_at ? " → " + e(x.end_at) : ""}</small><p>${e(x.actor)}</p><p class="muted">${e(x.detail)}</p></div>`,
					),
				)
			: empty("No events recorded."),
	);
	void run();
}
function showQuest(q) {
	const [name, c, m] = status[q.s],
		v = projects.find((p) => p.r === q.r);
	openSheet(
		repo(q.r),
		`<h2>${title(q.t)}</h2><div class="split">${pill(m + " " + name, c)}<small>${e(q.m)} · ${e(q.z)}</small></div>` +
			(q.pr ? panel("Pull request", prList([q.pr])) : "") +
			panel(
				"Quest details",
				`<div class="stack pad divider"><p class="mono muted">${e(q.p)}</p>${q.s === "active" ? "<p>Claimed without a linked open PR. Session activity is unknown.</p>" : ""}
 ${
		q.s === "blocked" || q.dc
			? `<div>${q.dc} requirements</div>${join(q.dep, (x) => {
					let d = allQ.find((a) => a.r === q.r && a.p === x);
					return d
						? button("quest:" + d.id, title(d.t) + " " + icon("chev", 14), "blue")
						: '<p class="mono">' + e(x) + "</p>";
				})}`
			: ""
 }
 ${q.wc ? '<b class="gold">' + q.wc + " waiting items</b>" + join(q.waits, (w) => "<p>" + e(w) + "</p>") : ""}
 ${link(github(q.r) + "/blob/HEAD/" + q.p.split("/").map(encodeURIComponent).join("/"), "Open quest on GitHub")}</div>`,
			) +
			button("log:" + v.id, "View milestones " + icon("right", 14), "chip"),
	);
}
function hostSheet(i) {
	const h = hosts[i],
		a = D.work.filter((x) => x.h === h.h),
		last = a.at(-1);
	openSheet(
		"<b>" + e(h.h) + "</b>",
		`<div id="hostDetails" data-index="${i}">${details(h)}</div>` +
			(last
				? `<div class="split"><small>${last.k} cores · last sample ${age(last.x)} ago</small>${pill("Hourly record", "muted")}</div>` +
					join(
						[
							["c", "CPU used", "blue"],
							["m", "Peak memory", "violet"],
							["d", "Free disk · GiB", "green"],
						],
						([k, t, c]) => {
							const f = k === "d" ? num : pct,
								v = a.map((x) => x[k]).filter(Number.isFinite);
							return panel(
								t,
								`<div class="pad"><div style="height:105px">${chart(
									a.map((x) => x[k]),
									c,
									true,
									a.map((x) => x.x.slice(0, 16)),
									f,
								)}</div><div class="axis"><span>${fmt(time(a[0].x))}</span><span>${v.length ? f(Math.min(...v)) + " – " + f(Math.max(...v)) : ""}</span><span>${fmt(time(last.x))}</span></div></div>`,
								"<b>" + f(last[k]) + "</b>",
							);
						},
					) +
					note(
						"Hourly samples · peak load per core " +
							num(last.l) +
							" · I/O stall " +
							pct(last.i) +
							" · " +
							num(last.g) +
							" gates · " +
							num(last.q) +
							" queued",
					)
				: empty("No hourly records. Sender heartbeat " + age(h.x) + " ago.")) +
			button("perf:CPU & waits", "CPU & waits " + icon("right", 13), "chip"),
	);
}
function dispatch(command) {
	if (command === "refresh") return refresh(true);
	const [key, a, b] = command.split(":"),
		v = projects[a];
	$("tooltip").hidden = true;
	if (key === "close") {
		closeSheet();
		return;
	}
	if (key === "jump") {
		selected = v.r;
		qs = "all";
		word = "";
		milestone = uniq(v.q.map((x) => x.m)).sort(sortMilestones)[b];
		return handleNav("book", b);
	}
	if (key === "repo") return repoSheet(v, b);
	if (key === "host") return hostSheet(+a);
	if (key === "quest") return showQuest(allQ[a]);
	if (key === "pr") return showPR(decodeURIComponent(a), +b);
	if (key === "inbox" || key === "dropped" || key === "drafts") {
		const ps =
			key === "inbox" ? openWaits() : key === "dropped" ? droppedPRs() : activePRs().filter((x) => x.d && !x.w);
		return openSheet(
			(key === "inbox" ? "PRs with waits" : key === "dropped" ? "Last dropped" : "Open drafts") +
				" " +
				count(ps.length),
			panel("", prList(ps)),
		);
	}
	if (key === "imports") return openSheet("Import inbox", panel("Issues without a quest label", importsList()));
	if (key === "report") return showReport(a);
	if (key === "cell") return cellSheet(decodeURIComponent(a));

	if (key === "schema")
		return openSheet(
			'<b class="mono">' + e(a) + "</b>",
			panel(
				"Columns " + count(D.schema[a].length),
				'<div class="line flow pad divider">' +
					join(D.schema[a], (x) => `<span class="mono count">${e(x)}</span>`) +
					"</div>",
			),
		);
	closeSheet();
	switch (key) {
		case "page":
			if (a === "queue") pipe = "All";
			return handleNav(a);
		case "range":
			range = +a;
			break;
		case "price":
			price = a;
			break;
		case "outcomeGroup":
			outcomeGroup = a;
			break;
		case "analysis":
			analysis = a;
			return handleNav("models");
		case "perf":
			perf = a;
			return handleNav("perf");
		case "pipe":
			pipe = a;
			break;
		case "pipeRepo":
			selected = v.r;
			pipe = "All";
			return handleNav("queue");
		case "mode":
			mode = a;
			break;
		case "sort":
			direction = sort === a ? -direction : 1;
			sort = a;
			break;
		case "more":
			limit = limit === 10 ? Infinity : 10;
			break;
		case "log":
			selected = v.r;
			word = "";
			milestone = null;
			qs = "all";
			return handleNav("book");
		case "expand": {
			const ms = uniq(selectedProject().q.map((x) => x.m)).sort(sortMilestones);
			milestone = milestone === ms[a] ? null : ms[a];
			$("questRows").innerHTML = questRows();
			return;
		}
	}
	render();
}
document.addEventListener("click", (ev) => {
	const target = ev.target.closest("[data-do]");
	if (target) dispatch(target.dataset.do);
	else if (ev.target === $("drawer")) closeSheet();
});
document.addEventListener("keydown", (ev) => {
	if (ev.key === "Escape") closeSheet();
});
document.addEventListener("input", (ev) => {
	const { id, value } = ev.target;
	if (id === "repoSearch") {
		scope = value;
		$("matrix").innerHTML = repositoryTable();
	}
	if (id === "questWord") {
		word = value;
		$("questRows").innerHTML = questRows();
	}
	if (id === "sourceSearch") $("catalog").innerHTML = catalog(value);
});
document.addEventListener("change", (ev) => {
	const { id, value } = ev.target;
	switch (id) {
		case "filter":
			filter = value;
			limit = 10;
			break;
		case "role":
			role = value;
			break;
		case "size":
			size = value;
			break;
		case "writerAxis":
			writerAxis = value;
			break;
		case "reviewerAxis":
			reviewerAxis = value;
			break;
		case "repoSelect":
			selected = value;
			pipe = "All";
			qs = "all";
			word = "";
			milestone = null;
			break;
		case "qstate":
			qs = value;
			break;
		default:
			return;
	}
	render();
});
document.addEventListener("pointermove", (ev) => {
	const el = ev.target.closest("[data-tip]"),
		tip = $("tooltip");
	if (!el?.dataset.tip || ev.pointerType === "touch") {
		tip.hidden = true;
		return;
	}
	tip.textContent = el.dataset.tip;
	tip.hidden = false;
	tip.style.left = Math.max(4, Math.min(ev.clientX + 13, innerWidth - tip.offsetWidth - 10)) + "px";
	tip.style.top =
		(ev.clientY + tip.offsetHeight + 18 > innerHeight ? ev.clientY - tip.offsetHeight - 10 : ev.clientY + 14) +
		"px";
});
document.addEventListener(
	"scroll",
	() => {
		$("tooltip").hidden = true;
	},
	true,
);
document.addEventListener("pointerleave", () => {
	$("tooltip").hidden = true;
});

void refresh();
