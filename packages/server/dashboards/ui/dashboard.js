import {
	$,
	action,
	button,
	bytes,
	chart,
	count,
	day,
	duration,
	e,
	empty,
	fmt,
	formatMsText,
	github,
	icon,
	illustration,
	join,
	link,
	mark,
	meter,
	money,
	note,
	num,
	panel,
	parseRoute,
	pct,
	pill,
	plural,
	ratio,
	repo,
	routeHash,
	scatter,
	sections,
	slug,
	sortMilestones,
	stamp,
	sum,
	table,
	tabs,
	uniq,
	utc,
} from "/display.js";
import { classifyPulls, queueCovered } from "/pipeline.js";

const art = illustration();
let D, now, today, dates;
let range = 7,
	price = "c",
	scope = "",
	filter = "active",
	qs = "all",
	word = "",
	milestone = null,
	prWord = "",
	prPage = 0,
	outcomeGroup = "repo",
	closedOnly = true,
	role = "",
	size = "",
	writerAxis = "escape_7d_pct",
	reviewerAxis = "findings_per_pr",
	pipe = "all",
	mode = "status",
	beforeFocus;
const age = (x) => (x ? duration((now - utc(x)) / 1000) : "—");
const fresh = (x, minutes) => x != null && now - utc(x) <= minutes * 60000 && utc(x) <= now;
const hardware = (h) => (fleet.has(h.h) ? h.latest : D.work?.findLast((x) => x.h === h.h));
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
	const incidents = $("broken");
	if (incidents) {
		// Live updates only change host buttons. Links keep their order, even for duplicate URLs.
		const index = [...incidents.querySelectorAll("a")].indexOf(document.activeElement);
		incidents.innerHTML = broken();
		if (index >= 0) incidents.querySelectorAll("a")[index].focus({ preventScroll: true });
	}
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
	const view = route();
	if (document.hidden || !D || !D.live.length || !(view.page === "attention" || view.tab === "fleet"))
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

const queueNote =
	"* Inferred or partial. A dash means incomplete GitHub or Quest queue coverage. Ready includes PRs with no observed merge in progress.";
const noPlans = "No subscription quota readings yet. Spend estimates use recorded model usage.";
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

let allQ, allP, hosts;
function index() {
	allP = classifyPulls(D.prs ?? [], D.traffic ?? [], D.polls ?? [], (x) => fresh(x, D.stall));
	const linked = new Map();
	for (const p of allP) {
		const key = p.r + ":" + p.q;
		if (p.q && !linked.has(key)) linked.set(key, p);
	}
	allQ = (D.quests ?? [])
		.filter((q) => q.kind === "quest")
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
	const beats = D.hosts ?? D.beats ?? [];
	hosts = uniq([...(D.expected ?? []), ...D.live, ...beats.map((x) => x.h), ...(D.work ?? []).map((x) => x.h)]).map(
		(h) => ({ ...beats.find((x) => x.h === h), h }),
	);
	updateFleet();
}

const bar = (q) =>
	`<span class="bar">${join(states, (k) => {
		const n = pick(q, k).length;
		return n ? `<i style="background:${swatches[k]};flex:${n}" data-tip="${status[k][0]} · ${n}"></i>` : "";
	})}</span>`;
const legend = (q = null) =>
	`<div class="key">${join(states, (s) => `<span><i style="background:${swatches[s]}"></i>${status[s][0]}${q ? " " + pick(q, s).length : ""}</span>`)}</div>`;
function trend(cur, prev, bad = false) {
	const delta = prev && cur != null ? Math.round(((cur - prev) / prev) * 100) : null;
	return delta == null
		? '<span class="change muted">No baseline</span>'
		: `<span class="change ${delta === 0 ? "muted" : delta > 0 !== bad ? "green" : "red"}">${delta > 0 ? "↗ +" : delta < 0 ? "↘ −" : ""}${Math.abs(delta)}%</span>`;
}
const dimensions = {
	sessions: ["Sessions", "blue"],
	merged: ["PRs merged", "green"],
	cost: ["Est. cost", "gold"],
	bugs: ["Escaped bugs", "red"],
};
const search = (id, ph, v) =>
	`<label class="input">${icon("search", 14)}<input type="search" id="${id}" aria-label="${ph}" placeholder="${ph}" value="${e(v)}"></label>`;
function select(id, options, v) {
	return `<select id="${id}" aria-label="${id}">${join(options, ([k, n]) => `<option value="${e(k)}" ${k === v ? "selected" : ""}>${e(n)}</option>`)}</select>`;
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
const stack = (x) => `<div class="stack">${x}</div>`,
	notice = (x) => `<div class="notice">${icon("warning", 16)}<span>${x}</span></div>`,
	list = (x) => `<div class="list">${x}</div>`;

const navLink = (hash, label, cls = "", active = false) =>
	`<a href="${e(hash)}" class="${cls}${active ? " on" : ""}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
const projectHash = (repo, tab) => routeHash({ page: "projects", repo, tab });
// Historical CI and spend rows can outlive admission or a repository rename.
const linkable = (r) => r?.includes("/") && !r.includes(" ");
function projectLink(r, tab) {
	if (!linkable(r)) return repo(r);
	return (D.repoSummary ?? D.repositories).some((x) => x.r === r)
		? navLink(projectHash(r, tab), repo(r))
		: link(github(r), repo(r));
}
const fileLink = (r, path, label) =>
	link(github(r) + "/blob/HEAD/" + path.replace(/^\//, "").split("/").map(encodeURIComponent).join("/"), label);
const prLink = (r, n, label = "PR " + n) => link(github(r) + "/pull/" + n, label);
function actionsLink(x) {
	const label = e([x.w, x.j].filter(Boolean).join(" / ") || "Actions");
	return linkable(x.r)
		? link(github(x.r) + "/actions?query=" + encodeURIComponent(`workflow:"${x.w}"`), label)
		: label;
}
const hint = (cmd) => `<code class="hint">/${e(cmd)}</code>`;
const waitLabels = {
	decision: "Maintainer decisions",
	prose: "Maintainer questions",
	action: "Maintainer actions / PC steps",
	outside: "Outside / agent waits",
};
const waitKind = (w) => (w.party.toLowerCase() === "maintainer" ? w.kind : "outside");
function waitText(w) {
	return (
		`<p>${w.pc ? pill("PC", "gold") + " " : ""}${waitKind(w) === "outside" ? `<b>${e(w.party)}</b> · ` : ""}${e(w.text)}</p>` +
		(w.kind !== "decision"
			? ""
			: `<ul class="choices">${join(
					JSON.parse(w.choices),
					(c) =>
						`<li><b>${e(c.label)}</b>${c.recommended ? ' <strong class="green">(Recommended)</strong>' : ""}${c.description ? " — " + e(c.description) : ""}</li>`,
				)}</ul>`)
	);
}
function structuredWaits(row) {
	if (!row.wait_items?.length) return join(row.waits, (w) => `<p>${e(w)}</p>`);
	return join(Object.entries(waitLabels), ([kind, label]) => {
		const waits = row.wait_items.filter((w) => waitKind(w) === kind);
		return waits.length ? `<div><h3 class="gold">${label}</h3>${join(waits, waitText)}</div>` : "";
	});
}
function needsMe() {
	const groups = { pick: [], decision: [], prose: [], action: [] };
	for (const x of D.needsMe) {
		const { url } = x;
		const source = x.n ? e(x.r) + " #" + x.n : e(x.r) + " · " + e(x.q);
		const item = (cmd, content) =>
			`<div class="triage"><div class="split flow"><b>${link(url, source)}</b>${hint(cmd)}</div>${content}</div>`;
		const waits = x.wait_items.filter((w) => waitKind(w) !== "outside");
		if (x.n && !x.d) {
			const [cmd, reason] = x.afk_unsure
				? ["quest-back", "AFK review"]
				: waits.length
					? [`quest-iterate ${url}`, "Waiting on you"]
					: [`quest-merge ${url}`, "Review passed"];
			groups.pick.push(item(cmd, `<p>${pill(reason, "gold")} ${title(x.t)}</p>`));
		}
		for (const w of waits)
			groups[w.kind].push(item(x.n ? `quest-iterate ${url}` : `quest-plan ${x.q}`, waitText(w)));
	}
	const body = join(Object.entries(groups), ([key, items]) =>
		items.length
			? `<section class="need"><h3>${key === "pick" ? "Ready PRs · pick or AFK review" : waitLabels[key]} ${count(items.length)}</h3><div class="needsGrid">${items.join("")}</div></section>`
			: "",
	);
	return panel(
		icon("bell") + "Needs me",
		body || `<div class="line green pad divider">${icon("check")} Nothing needs you right now.</div>`,
		D.needsMe.length === 100 ? "<small>First 100 PRs and quests</small>" : "",
	);
}
function broken() {
	const rows = [];
	const issue = (label, target, detail) =>
		rows.push(`<div class="incident">${pill(label, "red")}<b>${target}</b><span>${detail}</span></div>`);
	for (const x of D.ciFailing)
		issue(
			x.b > 0 ? "CI regression" : "CI",
			projectLink(x.r, "ci"),
			`${actionsLink(x)} · ${num(x.f)}/${num(x.n)} failed (${pct(ratio(x.f, x.n))})`,
		);
	for (const x of D.queueBacklogs) {
		if (x.n) issue("Dropped", prLink(x.r, x.n, e(x.r) + " #" + x.n), e(x.reason || "No reason recorded"));
		else
			issue(
				x.stale ? "Stale poll" : "Backlog",
				projectLink(x.r, "queue"),
				`${e(x.base)} · ${num(x.depth)} in queue · ${age(x.x)} ago`,
			);
	}
	for (const x of D.wastedChurn)
		issue(
			x.closed_prs >= 3 ? "Churn" : "Wasted spend",
			projectLink(x.r, "queue"),
			link(
				github(x.r) + "/pulls?q=is%3Apr+is%3Aclosed+is%3Aunmerged+closed%3A%3E%3D" + stamp(now - 7 * day),
				`${num(x.closed_prs)} closed without merge`,
			) +
				" · " +
				money(price === "c" ? x.sub_wasted_usd : x.wasted_usd) +
				" in 7d",
		);
	for (const x of D.stalePRs)
		issue("Stale PR", prLink(x.r, x.n, e(x.r) + " #" + x.n), `${age(x.u)} since update · ${title(x.t)}`);
	if (D.stalePRs[0]?.total > D.stalePRs.length)
		issue("Stale PRs", "Over 7 days", `Showing the oldest ${D.stalePRs.length} of ${num(D.stalePRs[0].total)}`);
	if (D.modelThroughput === null)
		issue("Throughput", navLink("#models/spend", "Models"), "Model throughput unavailable");
	for (const x of D.modelThroughput ?? [])
		if (x.degraded)
			issue(
				"Model throughput",
				navLink("#models/spend", e(x.m)),
				`${num(x.rt)} tok/active s vs ${num(x.bt)} baseline · p50 ${x.rp == null ? "—" : duration(x.rp / 1000)} · ${x.since ? "degraded " + age(x.since) : "onset unknown"} · hosts ${e((x.hosts ?? []).join(", ") || "—")}`,
			);
	for (const [i, h] of hosts.entries()) {
		const alerts = [...(h.alerts ?? [])];
		if (h.s === "missing" || h.s === "stale" || h.s === "no heartbeat")
			alerts.unshift(h.x ? "Last heartbeat " + age(h.x) + " ago" : "Missing heartbeat");
		if (alerts.length) issue("Host", button("host:" + i, e(h.h), "blue"), e(alerts.join(" · ")));
	}
	if (!D.gaps) issue("Telemetry", navLink("#system/sources", "Sources"), "Stream health unavailable");
	else
		for (const x of D.gaps)
			issue("Telemetry", navLink("#system/sources", e(x.s)), streamStatus(x) + " " + e(x.why));
	return rows.length ? panel(icon("warning") + "Broken right now " + count(rows.length), rows.join("")) : "";
}
const spendKey = () => (price === "c" ? "sub_spent" : "spent");
const pulseMetrics = () => [
	["merged", "Merges", "green", "quality"],
	["escaped", "Escapes", "red", "quality"],
	[spendKey(), price === "c" ? "Est. spend" : "API value", "gold", "spend"],
	["sessions", "Sessions", "blue", "summary"],
];
function attention() {
	const pulse = `<div class="surface pulse">${tabs(
		"range",
		[
			[1, "1D"],
			[7, "7D"],
		],
		range,
	)}${join(pulseMetrics(), ([key, label, color, tab]) => {
		const n = totalOrUnknown(D.pulse.slice(-range), (x) => x[key]);
		return navLink(
			"#models/" + tab,
			`<small>${label}</small><b class="${color}">${key === spendKey() ? money(n) : num(n)}</b>`,
		);
	})}<small>Complete UTC days</small></div>`;
	const recent = table(
		["Repository", "PR / quest", "Role", "Model · effort", "Host", "Finished", "API value"],
		D.recentSessions.map((x) => {
			const assigned = linkable(x.r);
			const host = hosts.findIndex((h) => h.h === x.host);
			return [
				projectLink(x.r),
				assigned && (x.pulls.length || x.quest)
					? `<div class="line flow">${join(x.pulls, (n) => prLink(x.r, n))}${x.quest ? fileLink(x.r, x.quest, e(x.quest.split("/").pop())) : ""}</div>`
					: "—",
				e(x.role),
				e([x.model || x.harness, x.effort].filter(Boolean).join(" · ")),
				host >= 0 ? button("host:" + host, e(x.host), "blue") : navLink("#system/fleet", e(x.host || "—")),
				age(x.finished),
				money(x.cost),
			];
		}),
		"compact",
	);
	return stack(
		needsMe() + `<div id="broken">${broken()}</div>` + directory(true) + pulse + panel("Recent sessions", recent),
	);
}

const questCount = (x) => sum(Object.values(x.states));
const hasWork = (x) => questCount(x) + x.draft + x.ready + x.merging > 0;
const active = (x) =>
	!x.archived && (hasWork(x) || x.maintainer_waiting || x.merged || x.escaped || x.spent || x.imports);
function progress(x) {
	const total = questCount(x);
	return total
		? `<div class="progress"><span class="bar">${join(Object.entries(x.states), ([key, n]) => {
				const state = key === "claimed" ? "active" : key;
				return `<i style="background:${swatches[state]};flex:${Number(n)}" data-tip="${status[state][0]} · ${num(n)}"></i>`;
			})}</span><span class="mono">${num(total)}</span></div>`
		: "—";
}
function health(x) {
	const [color, label] = x.archived
		? ["muted", "Archived"]
		: x.maintainer_waiting
			? ["gold", "Needs you"]
			: x.escaped
				? ["red", "Escapes this week"]
				: x.waiting || x.states.waiting
					? ["gold", "Waiting"]
					: active(x)
						? ["green", "Active"]
						: ["muted", "Quiet"];
	return `<span class="dot ${color}" data-tip="${label}" aria-label="${label}"></span>`;
}
function directory(home) {
	const tools = `<div class="line flow">${home || mode === "status" ? priceSwitch() : ""}${
		home
			? ""
			: search("repoSearch", "Search repositories", scope) +
				tabs(
					"mode",
					[
						["status", "Status"],
						["milestones", "Milestones"],
					],
					mode,
				)
	}${tabs(
		"filter",
		[
			["active", "Active"],
			["all", "All"],
			["archived", "Archived"],
		],
		filter,
	)}</div>`;
	return (
		panel(
			home ? navLink("#projects", "Projects " + icon("right")) : "Repositories",
			`<div id="matrix">${repositoryTable(home)}</div>`,
			tools,
		) + (!home && D.releases.length ? releases() : "")
	);
}
function repositoryTable(home) {
	const rows = D.repoSummary
		.filter(
			(x) =>
				(filter === "all" || (filter === "active" ? active(x) : x.archived)) &&
				(home || x.r.toLowerCase().includes(scope.toLowerCase())),
		)
		.sort(
			(a, b) =>
				b.maintainer_waiting - a.maintainer_waiting || b.merged - a.merged || questCount(b) - questCount(a),
		);
	if (!home && mode === "milestones") {
		const repoRows = rows.flatMap((x) =>
			inRepo(D.milestones, x.r)
				.sort((a, b) => sortMilestones(a.m, b.m))
				.map((m) => [
					projectLink(x.r),
					milestoneLink(x.r, m.m),
					progress(m),
					ntr(m.states.ready || 0, "gold"),
					ntr(m.states.claimed || 0, "green"),
					ntr(m.states.waiting || 0, "red"),
					ntr(m.states.blocked || 0),
				]),
		);
		return table(["Repository", "Milestone", "Quests", "Ready", "Claimed", "Waiting", "Blocked"], repoRows);
	}
	const imports = !home && rows.some((x) => x.seeded);
	return table(
		[
			"Repository",
			"Needs me",
			"Draft",
			"Ready",
			"Merging",
			"Quests",
			"Merges · 7d",
			price === "c" ? "Est. spend · 7d" : "API value · 7d",
			...(imports ? ["Imports"] : []),
		],
		rows.map((x) => [
			navLink(projectHash(x.r), health(x) + repo(x.r) + (x.archived ? " <small>Archived</small>" : "")),
			ntr(x.maintainer_waiting, "gold"),
			...[x.draft, x.ready, x.merging].map((n) => navLink(projectHash(x.r, "queue"), num(n))),
			progress(x),
			num(x.merged),
			money(x[spendKey()]),
			...(imports
				? [x.seeded ? link(github(x.r) + "/issues?q=is%3Aopen+is%3Aissue+-label%3Aquest", num(x.imports)) : "—"]
				: []),
		]),
		"compact",
	);
}
function milestoneLink(r, m) {
	return link(github(r) + "/tree/HEAD/quest/" + encodeURIComponent(m), e(m || "Ungrouped"));
}
function repoSelect(selected) {
	const groups = [
		["Active", (x) => !x.archived && hasWork(x)],
		["Other repositories", (x) => !x.archived && !hasWork(x)],
		["Archived", (x) => x.archived],
	];
	return `<select id="repoSelect" aria-label="Repository">${join(groups, ([label, test]) => {
		const items = D.repoSummary.filter(test);
		return items.length
			? `<optgroup label="${label}">${join(items, (x) => `<option value="${e(x.r)}" ${x.r === selected ? "selected" : ""}>${e(x.r)}${x.archived ? " · archived" : ""}</option>`)}</optgroup>`
			: "";
	})}</select>`;
}
function project(view) {
	const { repo: r, tab } = view;
	const quick = join(
		[
			["", "GitHub"],
			["/pulls", "PRs"],
			["/actions", "Actions"],
			["/issues", "Issues"],
		],
		([path, label]) => link(github(r) + path, label),
	);
	const header = `<div class="split flow"><div class="line flow">${navLink("#projects", "All projects", "blue")}${icon("chev")}${repoSelect(r)}</div><div class="line flow small">${quick}</div></div>`;
	return stack(header + subnav(view) + (tab === "queue" ? pipeline() : tab === "ci" ? projectCI() : questLog(r)));
}
function questLog(r) {
	const controls = `<div class="line flow">${search("questWord", "Search quests", word)}${select("qstate", [["all", "All states"], ...states.map((s) => [s, status[s][0]])], qs)}</div>`;
	return (
		panel(
			repo(r) + " " + count(allQ.length),
			`<div class="stack pad divider">${bar(allQ)}${legend(allQ)}</div>`,
			controls,
		) +
		`<div id="questRows" class="stack">${questRows()}</div>` +
		(D.issues.length
			? panel(
					"To import",
					table(
						["Issue", "Title"],
						D.issues.map((x) => [link(github(r) + "/issues/" + x.n, "#" + x.n), e(x.t)]),
					),
				)
			: "")
	);
}
function projectCI() {
	const trends = join(pulseMetrics().slice(0, 3), ([key, label, color]) => {
		const values = D.trends.map((x) => x[key]),
			labels = D.trends.map((x) => fmt(x.x)),
			format = key === spendKey() ? money : num;
		return panel(
			label,
			`<div class="pad"><div class="graph">${chart(values, color, true, labels, format)}</div><div class="axis"><span>${labels[0]}</span><span>${labels.at(-1)}</span></div></div>`,
			format(totalOrUnknown(values)),
		);
	});
	return stack(
		`<div class="split flow"><h2>Last 14 complete days · UTC</h2>${priceSwitch()}</div><div class="trends">${trends}</div>` +
			panel(
				"CI jobs · 7 days",
				table(
					["Workflow / job", "Runs", "Failures", "Fail %", "Regressions", "p95 wall", "CPU h"],
					D.ci.map((x) => [
						actionsLink(x),
						num(x.n),
						ntr(x.f, "red"),
						pill(pct(ratio(x.f, x.n)), x.f * 2 >= x.n ? "red" : "muted"),
						num(x.b),
						duration(x.t == null ? null : x.t / 1000),
						num(x.h),
					]),
				),
			),
	);
}
function pollChips(x) {
	const members = x.members
		.map((n, j) => ({ n, testing: x.testing[j] }))
		.sort((a, b) => Number(b.testing) - Number(a.testing));
	const chip = ({ n, testing }) =>
		button(prCommand(x.r, n), (testing ? "Testing " : "") + "#" + n, "chip" + (testing ? " testing" : ""));
	return `<div class="members">${join(members.slice(0, 12), chip)}${members.length > 12 ? `<details><summary>+${members.length - 12} more</summary>${join(members.slice(12), chip)}</details>` : ""}</div>`;
}
const prFilters = {
	all: "All",
	dropped: "Dropped",
	wait: "Waiting",
	merging: "Merging",
	pr: "Ready",
	draft: "Draft",
};
function pullRows() {
	const query = prWord.toLowerCase();
	const matches = allP.filter(
		(x) =>
			(pipe === "all" || (pipe === "wait" ? x.w : pipe === "dropped" ? x.dropped : x.s === pipe)) &&
			`#${x.n} ${x.t} ${x.q || ""}`.toLowerCase().includes(query),
	);
	const pages = Math.ceil(matches.length / 25);
	prPage = Math.min(prPage, Math.max(0, pages - 1));
	return (
		prList(matches.slice(prPage * 25, prPage * 25 + 25)) +
		(pages > 1
			? `<div class="split pad">${prPage ? button("prPage:" + (prPage - 1), "← Previous", "chip") : "<span></span>"}<small>${prPage + 1} / ${pages} · ${num(matches.length)} PRs</small>${prPage + 1 < pages ? button("prPage:" + (prPage + 1), "Next →", "chip") : ""}</div>`
			: "")
	);
}

function questRows() {
	const ms = uniq(allQ.map((x) => x.m)).sort(sortMilestones);
	return (
		join(ms, (m, i) => {
			const all = allQ.filter((q) => q.m === m),
				list = all
					.filter(
						(q) =>
							(qs === "all" || q.s === qs) &&
							(q.t + " " + q.p).toLowerCase().includes(word.toLowerCase()),
					)
					.sort((a, b) => states.indexOf(a.s) - states.indexOf(b.s)),
				ready = pick(list, "ready").length;
			const opened = milestone === m || word || qs !== "all",
				shown = opened ? list : list.slice(0, i === 0 ? 6 : 2);
			if (!list.length) return "";
			return panel(
				`<span class="gold">${icon("flag", 17)}</span>${milestoneLink(all[0].r, m)} ${count(list.length)}`,
				`<div class="qpixels">${join(list, (q) => button("quest:" + q.id, status[q.s][2], "", status[q.s][0] + " · " + q.t).replace("<button", '<button style="color:' + swatches[q.s] + '"'))}</div>${join(
					shown,
					(q) => {
						const [name, c, marker] = status[q.s];
						return button(
							"quest:" + q.id,
							`${pill(marker + " " + name, c)}<span class="mono" style="color:${{ XS: "#9ba5b4", S: "#4ade80", M: "#4da3ff", L: "#b98cff", XL: "#ff9a3c" }[q.z] || "#aaa"}">${e(q.z || "·")}</span><span class="qdesc">${title(q.t)}</span><small class="tail">${q.pr ? "PR " + q.pr.n : q.s === "blocked" ? plural(q.dc, "requirement") : q.wc ? plural(q.wc, "wait") : ""}</small><span class="muted">${icon("chev", 13)}</span>`,
							"qr",
						);
					},
				)}${list.length > (i === 0 ? 6 : 2) && !word && qs === "all" ? `<div class="divider tight center">${button("expand:" + i, opened ? "Show fewer" : "Show all " + list.length + " quests", "small blue")}</div>` : ""}`,
				`<div class="line"><small>${ready} ready · ${pick(list, "blocked").length} blocked</small></div>`,
			);
		}).trim() || empty("No matching quests in this repository.")
	);
}

function pipeline() {
	const verified = queueCovered(allP, D.polls, (x) => fresh(x, D.stall));
	const times = dates.slice(-7).map((x) => {
		const rows = D.queueTimes.filter((y) => y.x === x);
		const peak = (k) => {
			const series = rows.map((y) => y[k]).filter(Number.isFinite);
			return series.length ? Math.max(...series) : null;
		};
		return { x, w: peak("w"), b: peak("b") };
	});
	const observations = D.polls.map((x) => [
		e(x.base),
		age(x.x),
		fresh(x.x, D.stall) ? num(x.members.length) : "Stale",
		pollChips(x),
	]);
	return stack(
		(verified ? "" : notice(queueNote)) +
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
				"Open PRs " + count(allP.length),
				'<div id="pullRows">' + pullRows() + "</div>",
				'<div class="line flow">' +
					search("prSearch", "Search PRs", prWord) +
					tabs("pipe", Object.entries(prFilters), pipe) +
					"</div>",
			) +
			panel(
				"Queue history",
				D.traffic.length
					? table(
							["Pull request", "Last event", "Time ago", "Duration", "Reason"],
							D.traffic.map((x) => [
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
		pools = uniq(all.map((s) => s.o)).sort((a, b) => (POOLS[a] ?? a).localeCompare(POOLS[b] ?? b));
	if (!all.length) return panel("Subscriptions", note(noPlans));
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
			return `<div class="acct"><span class="clip">${poolName(o)} <small class="muted">${up.length}/${here.length}</small></span>${meter(best?.used, best?.used >= 80 ? "gold" : "green")}<span class="right mono">${pct(best?.used)}</span><span class="right mono">${untilReset(next)}</span></div>`;
		})}</div>${note(`Accounts available · lowest limiting use · next reset. Readings over ${PLAN_FRESH} minutes old are unavailable.`)}`,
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
	const rows = bucket(D.pools),
		days = dates.slice(-range);
	if (!rows.length) return "";
	return panel(
		"Subscription pools",
		table(
			[
				"Pool",
				"Burn · seat-week %",
				'<span class="trend-label">Trend</span>',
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
function bigChart(k) {
	const [label, c] = dimensions[k];
	const values = dates.map((day) => {
			const on = (rows) => rows.filter((row) => time(row.x) === day);
			if (k === "sessions") return on(D.budget)[0]?.n;
			if (k === "cost") return totalOrUnknown(on(D.prices), (x) => x[price]);
			if (k === "merged") return D.changes.length ? sum(on(D.changes), (x) => x.m) : null;
			return D.changes.length || D.quality.length ? on(D.quality).length : null;
		}),
		known = values.filter(Number.isFinite),
		labels = dates.map(fmt),
		f = k === "cost" ? money : num;
	return `<div class="split"><b>${label}${k === "cost" && price === "a" ? " · API basis" : ""}</b><small>${f(Math.min(...known))} – ${f(Math.max(...known))} per day</small></div><div class="graph">${chart(values, c, true, labels, f)}</div><div class="axis">${join(
		labels.filter((_, i) => (i % 4 === 0 && i < 12) || i === 13),
		(x) => `<span>${x}</span>`,
	)}</div>`;
}
function chartPair(a, b) {
	return `<div class="pair">${join([a, b], (k) => panel("", `<div class="pad">${bigChart(k)}</div>`))}</div>`;
}
const prCommand = (r, n) => "pr:" + encodeURIComponent(r) + ":" + n;
function linkPR(r, n) {
	return !n ? "—" : button(prCommand(r, n), "PR " + n, "blue");
}
function prList(ps) {
	return ps.length
		? `<div class="list">${join(ps, (p) => action(p.dropped ? "warning" : p.w ? "answer" : "queue", p.dropped ? "red" : p.w ? "gold" : status[p.s][1], e(p.t), slug(p.r) + " · PR " + p.n + " · " + (p.dropped ? "Dropped · " + e(p.drop_reason || "No reason recorded") : p.w ? plural(p.w, "wait") : p.last ? e(p.last.s) + (p.inferred ? "*" : "") : status[p.s][0]) + " · " + age(p.u), prCommand(p.r, p.n)))}</div>`
		: empty("No open PRs match this view.");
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
const filters = new Map();
function paged(id, rows, label, fields, thin = false) {
	if (!filters.has(id)) filters.set(id, { query: "", page: 0, all: false, thin: false });
	const f = filters.get(id);
	const matches = rows.filter(
		(x) =>
			(!f.thin || !x.thin) &&
			fields.some((k) =>
				String(x[k] ?? "")
					.toLowerCase()
					.includes(f.query.toLowerCase()),
			),
	);
	const pages = Math.ceil(matches.length / 25);
	f.page = Math.max(0, Math.min(f.page, pages - 1));
	const start = f.page * 25;
	const controls =
		search(id + "Search", "Search " + label, f.query) +
		(thin
			? `<label><input type="checkbox" id="${id}Thin" ${f.thin ? "checked" : ""}> Hide thin (&lt;10 PRs)</label>`
			: "") +
		(pages > 1 && !f.all
			? (f.page ? button("page:" + id + ":" + (f.page - 1), "Previous", "chip") : "") +
				`<small>${start + 1}–${Math.min(start + 25, matches.length)} of ${matches.length}</small>` +
				(f.page + 1 < pages ? button("page:" + id + ":" + (f.page + 1), "Next", "chip") : "")
			: "") +
		(pages > 1 || f.all ? button("all:" + id, f.all ? "Show 25" : "Show all " + matches.length, "chip") : "");
	return {
		matches,
		rows: f.all ? matches : matches.slice(start, start + 25),
		controls: `<div class="line flow pad">${controls}</div>`,
	};
}
function experimentArm(x, control, total) {
	const catches = (n) => (n == null ? "—" : Number(n).toLocaleString("en-US", { maximumSignificantDigits: 3 })),
		writer = x.surface === "writer",
		base = x.arm === x.control,
		color = base ? "blue" : "gold",
		cost = writer ? "mean_usd" : "per_pr_usd",
		api = (key) => money(x[key]) + (x[writer ? "mean_usd_complete" : "spend_usd_complete"] ? "" : " *"),
		sub = (key) => money(x[key]) + (x.sub_usd_complete ? "" : " *");
	const title = `<div class="split"><b class="${color}">${e(x.label)} · ${e(x.arm)}${base ? " (control)" : ""}</b>
		<span class="mono">${x.prs ? cellCount(x) + " PRs" : "No assigned PRs"} · ${pct(ratio(x.prs, total))} vs ${pct((100 * x.share) / 256)}</span></div>`;
	const progress = `<div style="padding:9px 0">${meter(ratio(x.merged_7d, x.target_prs), color)}</div>
		<small>${num(x.merged_7d)} / ${num(x.target_prs)} mature · ETA ${x.eta_at ? time(x.eta_at) : "—"}</small>`;
	if (!x.prs) return `<div>${title}${progress}</div>`;
	const details = writer
		? [
				`${api(cost)} API · ${sub("sub_mean_usd")} est. / merged PR`,
				`28d escapes ${escapes(x, "28d")}`,
				`Ran: ${e(x.writers.join(", "))}`,
			]
		: [
				`${api(cost)} API · ${sub("sub_per_pr_usd")} est. / PR`,
				`${api("per_fix_usd")} API · ${sub("sub_per_fix_usd")} est. / fix`,
				`${num(x.rounds)} rounds · ${num(x.findings_per_pr)} findings / PR`,
				`${pct(x.fixed_pct)} fixed · ${pct(x.refuted_pct)} refuted · ${catches(x.unique_per_pr)} unique catches / shared PR`,
				`${num(x.wrong_approach_prs)} wrong-approach PRs · ${num(x.missed_bugs)} missed bugs`,
			];
	if (!base && control?.prs) {
		const delta = (key, format) => {
			if (x[key] == null || control[key] == null) return "—";
			const d = x[key] - control[key];
			return (d < 0 ? "-" : d > 0 ? "+" : "") + format(Math.abs(d));
		};
		details.push(
			`vs control · ${delta("escape_7d_pct", (v) => num(v) + " pp")} escapes · ${delta(cost, money)} API`,
		);
	}
	return `<div>${title}${progress}<div>7d escapes ${escapes(x, "7d")}</div>${join(details, (line) => `<div><small>${line}</small></div>`)}</div>`;
}

function experimentCards() {
	const observed = new Map(D.experiments.map((x) => [x.cell, x]));
	const cohorts = uniq([...D.designs, ...D.experiments].map((x) => x.cohort));
	return stack(
		`<div class="cards">${join(cohorts, (k) => {
			const arms = D.designs
					.filter((x) => x.cohort === k)
					.map((x) => ({
						prs: 0,
						merged_7d: 0,
						...x,
						...observed.get(x.cell),
					})),
				control = arms.find((x) => x.arm === x.control),
				unknown = D.experiments.find((x) => x.cohort === k && x.arm === "unknown"),
				total = sum(arms, (x) => x.prs);
			return panel(
				e(k),
				`<div class="pad divider"><div class="stack">${join(arms, (x) => experimentArm(x, control, total))}</div></div>` +
					(unknown ? note(`Unknown assignment: ${cellCount(unknown)} recent PRs.`) : ""),
				pill(e(control?.surface ?? unknown?.surface) + " · Active", "blue") +
					pill(total ? "Observed" : "No assigned PRs", total ? "green" : "gold"),
			);
		})}</div>` +
			(!cohorts.length ? empty("No active experiments.") : "") +
			note(
				"Lifetime · Each PR counts once per experiment under its assigned arm. Escapes show Wilson 95% intervals. Targets compare each arm with control at 10% vs 15% 7-day escapes, 5% significance and 80% power. ETA projects maturity from merges over the last 14 days or since launch. Unknown counts recent size matches without a recorded assignment, including possible ineligible PRs. Thin means under 10 PRs. Est. uses $200/month subscriptions. * Partial pricing.",
			),
	);
}

function models(tab) {
	const sizes = select("size", [["", "All sizes"], ...["XS", "S", "M", "L", "XL"].map((s) => [s, s])], size);
	let body = "";
	const sized = (rows) => rows.filter((x) => !size || x.size === size);
	if (tab === "summary") {
		const roles = uniq(D.models.map((x) => x.r)).sort();
		const controls = `<div class="line flow">${select("role", [["", "All roles"], ...roles.map((r) => [r, r])], role)}${sizes}</div>`;
		const items = D.models.filter((x) => (!role || role === x.r) && (!size || x.z === size));
		const performance = paged("performance", items, "models", ["m", "r", "e", "z"]);
		const writers = paged("writers", sized(D.writers), "writers", ["model", "effort", "size", "harness"], true);
		body = stack(
			panel(
				"Model performance " + count(performance.matches.length),
				performance.controls +
					(performance.rows.length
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
								performance.rows.map((x) => [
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
									x.d > 0
										? `<span class="${x.b > 0 ? "gold" : "green"}">${x.b} / ${x.d}</span>`
										: "—",
								]),
							)
						: empty("No matching cells.")) +
					note(
						"Lifetime totals · Activity covers 14 complete UTC days. Grouped by model and effort that ran. Escapes use only PRs with seven days of follow-up. Missing denominators stay blank. Subscription estimates exclude unpriced usage. * Partial API pricing.",
					),
				controls,
			) +
				panel(
					"Writer frontier " + count(writers.matches.length),
					writers.controls +
						frontier(
							writers.matches,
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
							writers.rows.map((x) => [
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
	} else if (tab === "decisions") {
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
	} else if (tab === "reviewers") {
		const reviewers = paged(
			"reviewers",
			sized(D.reviewers),
			"reviewers",
			["model", "effort", "seat", "size"],
			true,
		);
		body = panel(
			"Reviewer ROI " + count(reviewers.matches.length),
			reviewers.controls +
				frontier(
					reviewers.matches,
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
					reviewers.rows.map((x) => [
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
	} else if (tab === "experiments") {
		body = experimentCards();
	} else if (tab === "coverage") {
		const merged = Number(D.prCoverage[0]?.merged_prs ?? 0),
			none = D.prCoverage.find((x) => x.host === "(no sessions)");
		body = panel(
			"Merged PR coverage · 30 days",
			`<div class="pad divider"><div class="split"><b>${num(merged)} merged PRs</b><span class="mono">${pct(ratio(merged - Number(none?.prs ?? 0), merged))} with sessions on record</span></div></div>` +
				table(
					["Host", "PRs", "Share", "Complete", "Lower bound", "Sessions"],
					D.prCoverage.map((x) => [
						hostLink(x.host),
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
	}
	return stack(body);
}
function modelSpend() {
	const names = uniq(D.shifts.map((x) => x.m)),
		rows = names
			.map((m) => {
				const z = D.shifts.filter((x) => x.m === m);
				return {
					m,
					a: totalOrUnknown(z, (x) => x[price]),
					s: dates.map((x) =>
						totalOrUnknown(
							z.filter((y) => y.x === x),
							(v) => v[price],
						),
					),
				};
			})
			.filter((x) => x.s.some((v) => v > 0))
			.sort((a, b) => b.a - a.a);
	return panel(
		"By model · 14 complete days",
		rows.length
			? table(
					["Model", '<span class="trend-label">Trend</span>', "7 days", "Prior 7 days", "Change"],
					rows.map((x) => {
						const a = totalOrUnknown(x.s.slice(-7)),
							b = totalOrUnknown(x.s.slice(0, 7));
						return [
							e(x.m || "Unattributed"),
							`<div class="mini">${chart(x.s, "blue")}</div>`,
							money(a),
							money(b),
							trend(a, b, true),
						];
					}),
				)
			: empty("No model spend recorded."),
	);
}
function modelThroughput() {
	if (D.throughput === null)
		return panel("Throughput & duration · 2h vs prior 7d", empty("Model throughput unavailable."));
	const rows = D.throughput ?? [];
	const sparkline = (x) => {
		const values = new Map(
			(x.trend ?? []).map(([at, value]) => [
				Math.floor(utc(at) / (day / 24)),
				value == null ? null : Number(value),
			]),
		);
		const end = Math.floor(now / (day / 24));
		return chart(
			Array.from({ length: 168 }, (_, i) => values.get(end - 167 + i) ?? null),
			"blue",
		);
	};

	const body =
		(rows.length
			? table(
					[
						"Model",
						'<span class="trend-label">Trend</span>',
						"Status",
						"Recent tok/active s",
						"Baseline",
						"Recent p50/p90",
						"Baseline p50/p90",
						"Reviewing p50/p90",
						"Baseline reviewing p50/p90",
						"Freshness",
						"Sessions",
					],
					rows.map((x) => [
						e(x.m),
						`<div class="mini">${sparkline(x)}</div>`,
						x.degraded
							? pill("Attention", "red")
							: x.status === "insufficient-data"
								? pill("Insufficient data", "gold")
								: "OK",
						num(x.rt),
						num(x.bt),
						duration(x.rp == null ? null : x.rp / 1000) +
							" / " +
							duration(x.r90 == null ? null : x.r90 / 1000),
						duration(x.bp == null ? null : x.bp / 1000) +
							" / " +
							duration(x.b90 == null ? null : x.b90 / 1000),
						duration(x.rrp == null ? null : x.rrp / 1000) +
							" / " +
							duration(x.rrp90 == null ? null : x.rrp90 / 1000),
						duration(x.brrp == null ? null : x.brrp / 1000) +
							" / " +
							duration(x.brrp90 == null ? null : x.brrp90 / 1000),
						x.fresh ? age(x.fresh) : "—",
						num(x.rn) + " / " + num(x.bn),
					]),
				)
			: empty("No model throughput data.")) +
		note(
			"Token-weighted output throughput. The baseline excludes the recent two hours. Models need at least 10 sessions in both windows before degradation is flagged.",
		);
	return panel("Throughput & duration · 2h vs prior 7d", body);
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
				.filter((x) => x.all_models === (outcomeGroup === "repo") && (!closedOnly || x.closed_prs > 0))
				.sort(
					(a, b) =>
						b.week.localeCompare(a.week) ||
						(b[prefix + "wasted_usd"] ?? -1) - (a[prefix + "wasted_usd"] ?? -1),
				)
				.map((x) => [
					e(x.week),
					projectLink(x.repository),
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
			button("closed", closedOnly ? "Show all closes" : "Closed &gt; 0", "chip") +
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
	const rows = D.repositories
			.map(({ r }) => ({
				r,
				spend: totalOrUnknown(inRepo(bucket(D.prices), r), (z) => z[price]),
				merged: sum(inRepo(bucket(D.changes), r), (z) => z.m),
			}))
			.filter((x) => bucket(inRepo(D.prices, x.r)).length)
			.sort((a, b) => b.spend - a.spend),
		tot = bucket(D.prices),
		un = sum(tot, (x) => x.un);
	return stack(
		`<div class="split flow">${priceSwitch()}<small>${sum(tot, (x) => x.i)} incomplete records · ${money(un)} unmapped API value</small></div>` +
			pricingGaps(tot, range) +
			chartPair("cost", "sessions") +
			modelSpend() +
			modelThroughput() +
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
							projectLink(p.r),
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
		culprits = paged("culprits", bugs, "culprits and fixes", ["r", "n", "a", "b", "f"]),
		groups = uniq(bugs.map((x) => x.r)),
		rows = groups.map((r) => [r, inRepo(bugs, r)]).sort((a, b) => b[1].length - a[1].length);
	return stack(
		chartPair("bugs", "merged") +
			panel(
				"Escapes by repository",
				table(
					["Repository", "Escapes", "People", "Checks", "Reviewers", "Other / unknown"],
					rows.map(([r, a]) => [
						projectLink(r),
						a.length,
						...["person", "check", "reviewer"].map((s) => a.filter((x) => x.a === s).length),
						a.filter((x) => !["person", "check", "reviewer"].includes(x.a)).length,
					]),
				),
			) +
			panel(
				"Culprit and fix " + count(culprits.matches.length),
				culprits.controls +
					table(
						["Culprit", "PR", "Found by", "Delay", "Fix repo", "Fix", "Fix API"],
						culprits.rows.map((x) => [
							repo(x.r),
							linkPR(x.r, x.n),
							e(x.a || "Unknown"),
							x.l == null ? "—" : duration(x.l * 86400),
							x.b ? slug(x.b) : "—",
							linkPR(x.b, x.f),
							money(x.c),
						]),
					) +
					note("Grouped by discovery date. Each row is a breakage. A fix can address multiple breakages."),
			),
	);
}
const hostLink = (name) =>
	!name || name.startsWith("(") ? e(name || "—") : button("hardware:" + encodeURIComponent(name), e(name), "blue");
async function hardwareSheet(name) {
	openSheet(e(name), '<div id="loadingHost">Loading…</div>');
	const target = $("loadingHost");
	try {
		const { data } = await fetchData("/dashboard/system/fleet");
		if (target.isConnected) hostSheet(null, data.beats.find((x) => x.h === name) ?? { h: name }, data.work);
	} catch {
		if (target.isConnected) target.textContent = "Host history unavailable.";
	}
}
function hardwareStatus(h, last) {
	if (fleet.has(h.h)) return h.label === "Live" ? "Live" : hostLabel(h);
	if (last) return (fresh(last.x, 120) ? "Hourly" : "Stale") + " · " + age(last.x);
	if (fresh(h.x, D.stale)) return "Active · no HW";
	if (h.x) return "Stale · " + age(h.x);
	return "Missing";
}
const failRate = (x) => {
	const rate = ratio(x.f, x.n);
	return rate >= 50 ? pill(pct(rate), "red") : pct(rate);
};
function sampleAge(x) {
	return fresh(x, 120) ? age(x) : pill("Stale · " + age(x), "gold");
}
function limits() {
	const byHost = new Map();
	for (const { h, r, p, x } of D.quota) {
		const row = byHost.get(h) ?? { h, x, lowest: Infinity };
		row[r] = p;
		if (p != null) row.lowest = Math.min(row.lowest, p);
		if (x < row.x) row.x = x;
		byHost.set(h, row);
	}
	return panel(
		"GitHub rate limits",
		table(
			["Host", "REST (core)", "GraphQL", "Sample age"],
			[...byHost.values()]
				.sort((a, b) => a.lowest - b.lowest)
				.map((row) => [e(row.h), pct(row.core), pct(row.graphql), sampleAge(row.x)]),
		) + note("Oldest reported resource per host. Samples over two hours old are stale."),
	);
}
function hostPanel(h, i) {
	let history = D.work.filter((x) => x.h === h.h),
		last = hardware(h);
	return `<div class="surface host"><div class="split flow"><h3 class="title">${icon("host", 16)}${e(h.h)}</h3>${pill(hardwareStatus(h, last), freshHardware(h) ? "blue" : "gold")}</div>
 <small>Heartbeat ${age(h.x)} · 24h · ${num(h.n ?? 0)} sessions · ${num(h.r ?? 0)} reviews</small>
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
function performancePage(tab) {
	let body = "";
	if (tab === "fleet")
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
					hosts.map((h, i) => {
						const l = D.work?.findLast((x) => x.h === h.h);
						return [
							button("host:" + i, e(h.h), "blue"),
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
	if (tab === "plans") body = capacity() + plans() + (D.quota.length ? limits() : "");
	if (tab === "ci")
		body =
			panel(
				"CI regressions · 7 days",
				table(
					[
						"Repository",
						"Actions · workflow / job",
						"Runs",
						"Failures",
						"Fail %",
						"Flagged",
						"p95 wall",
						"CPU h",
						"Nix builds",
					],
					D.ci.map((x) => [
						projectLink(x.r),
						actionsLink(x),
						num(x.n),
						ntr(x.f, "red"),
						failRate(x),
						ntr(x.b, "gold"),
						duration(x.t == null ? null : x.t / 1000),
						num(x.h),
						num(x.p),
					]),
				) +
					note(
						"Flagged by ClickHouse against earlier successful runs. A dash means no measurement. Jobs with at least 50% failures appear first, then by flagged runs.",
					),
			) +
			(D.benchmark.length
				? panel(
						"Benchmark changes",
						table(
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
							),
					)
				: "") +
			(D.flakes.length
				? panel(
						"Flaky tests",
						table(
							["Repo", "Test", "Runs"],
							D.flakes.map((x) => [repo(x.r), e(x.t), x.n]),
						),
					)
				: "") +
			(!D.benchmark.length && !D.flakes.length ? note("No benchmark changes or flaky tests reported.") : "");
	if (tab === "caches")
		body =
			`<div class="pair">${join(["mbx", "tasks"], (k) => {
				const xs = D.cacheTrend.filter((x) => x.k === k),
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
						xs.length ? sampleAge(xs.at(-1).x) : "",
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
					"<small>Last bucket · " + sampleAge(xs.at(-1)?.x) + "</small>",
				);
			})}</div>` +
			(D.cacheMore.length
				? panel(
						"Cache counters · 7 days",
						table(
							["Cache", "Counter", "Count"],
							D.cacheMore.map((x) => [e(x.k), e(x.c), /bytes/i.test(x.c) ? bytes(x.n) : num(x.n)]),
						),
					)
				: "") +
			panel(
				"Remote task cache",
				D.ratios.length
					? table(
							["Repo", "Task", "Hits", "Lookups", "Hit %"],
							D.ratios.map((x) => [
								repo(x.r),
								e(x.k),
								num(x.h),
								num(x.n),
								Number(x.h) === 0 && x.n > 0 ? pill("0%", "red") : pct(ratio(x.h, x.n)),
							]),
						)
					: empty("No authenticated remote lookup samples."),
			);
	if (tab === "commands")
		body =
			panel(
				"CPU consumed · 7 days",
				table(
					["Host", "Repository", "Command", "Runs", "CPU h", "Peak GiB", "Failed", "Fail %"],
					D.cpu.map((x) => [
						hostLink(x.h),
						projectLink(x.r),
						e(x.c),
						num(x.n),
						num(x.t),
						num(x.m),
						num(x.f),
						failRate(x),
					]),
				),
			) +
			panel(
				"Time waiting for admission · 7 days",
				table(
					["Host", "Repository", "Task", "Reason", "Waits", "Wall time"],
					D.waits.map((x) => [
						hostLink(x.h),
						projectLink(x.r),
						e(x.c || "Agent"),
						e(x.y || "Unknown"),
						num(x.n),
						duration(x.t),
					]),
				),
			);
	return stack(body);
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
		const items = all.filter((s) => new RegExp(re).test(s));
		all = all.filter((s) => !items.includes(s));
		return !items.length
			? ""
			: `<details class="surface pad" ${query ? "open" : ""}><summary>${k} ${count(items.length)}</summary><div class="line flow">${join(items, (s) => button("schema:" + s, e(s), "mono chip"))}</div></details>`;
	});
}
function supportingReports(query = "") {
	const groups = new Map();
	for (const r of D.reports) {
		if (![r.id, r.title, r.description].some((v) => v?.toLowerCase().includes(query.toLowerCase()))) continue;
		const group = /^(ci|queue|drops|benchmark|flakes)/.test(r.id)
			? "Pipeline & CI"
			: /^(host|quota|saturation|workloads|taskCache|promptCache|health|ingestion|coverage)/.test(r.id)
				? "System"
				: /^(pr|lifecycle|escapes|culprits|finders|rework|bugs|dismissal|rulesDeltas)/.test(r.id)
					? "PRs & quality"
					: /^(pulse|milestones|burndown|quests|claims|pulls)/.test(r.id)
						? "Projects"
						: "Models & spend";
		if (!groups.has(group)) groups.set(group, []);
		groups.get(group).push(r);
	}
	return (
		join(
			[...groups],
			([name, items]) =>
				`<details class="pad divider" ${query ? "open" : ""}><summary>${name} ${count(items.length)}</summary><div class="line flow">${join(items, (r) => button("report:" + r.id, e(r.title), "chip", r.description || r.title))}</div></details>`,
		) || empty("No matching reports.")
	);
}
function sources() {
	const allOpen = D.repositories.filter((x) => !x.archived);
	return stack(
		panel(
			"Ingestion",
			table(
				["Stream", "Status", "Records", "Observed", "Arrived"],
				D.events
					.map((x) => [
						e(x.s),
						`<div class="line flow">${streamStatus(x)}${x.why ? "<small>" + e(x.why) + "</small>" : ""}</div>`,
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
		) +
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
								"#projects",
							],
							[
								"cost",
								"Cost",
								"Subscription equivalents and API value. Incomplete costs remain partial.",
								"#models/spend",
							],
							[
								"clock",
								"Hosts & plans",
								D.plans.length
									? `Quota readings from ${uniq(D.plans.map((x) => x.p + "/" + x.a)).length} subscription seats. GitHub rate limits per host.`
									: noPlans,
								"#system/plans",
							],
							[
								"models",
								"Experiments",
								"Writer and reviewer arms. Recent unassigned writes and reviews show as unknown.",
								"#models/experiments",
							],
						],
						([ic, t, s, a]) => action(ic, "blue", t, s, a),
					) +
						`<details class="pad"><summary>Queue by repository</summary>${note(queueNote)}<div class="line flow">${join(
							D.repositories.filter((x) => linkable(x.r)),
							(x) =>
								navLink(projectHash(x.r, "queue"), e(x.r) + (x.archived ? " · archived" : ""), "chip"),
						)}</div></details>`,
				),
			) +
			panel(
				"Dates and scope",
				note(
					"Trends cover complete UTC days, including unassigned spend and archived work. Current status uses the GitHub App inventory. A fresh page can still contain old source data.",
				),
			) +
			pricingGaps(bucket(D.prices, 7), 7) +
			panel(
				"Supporting reports " + count(D.reports.length),
				`<div id="reports">${supportingReports()}</div>`,
				search("reportSearch", "Find a report", ""),
			) +
			`<div class="split flow"><h2>ClickHouse catalog ${count(D.catalog.length)}</h2>${search("sourceSearch", "Find a table or column", "")}</div><div id="catalog" class="stack">${catalog()}</div>`,
	);
}

function showReport(id) {
	const report = D.reports.find((x) => x.id === id);
	const choices = {
		days: ["1", "7", "30"],
		dimension: ["repository", "role", "size", "harness", "model", "effort", "host"],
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
			: `<label class="input"><input id="${key}" placeholder="All" value="${e(key === "repo" && report.filters.includes("pr") ? D.repositories[0]?.r : "")}" ${key === "pr" ? 'type="number" required min="1"' : ""}></label>`;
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

const pages = {
	attention: ["Attention", "bell"],
	projects: ["Projects", "book"],
	models: ["Models & Spend", "models"],
	system: ["System", "perf"],
};
const route = () => parseRoute(location.hash);
function subnav(view) {
	return `<div class="tabs">${join(Object.entries(sections[view.page]), ([tab, label]) => navLink(routeHash({ ...view, tab }), label, "", tab === view.tab))}</div>`;
}
function reads({ page, repo, tab }) {
	if (page === "attention") return ["attention"];
	if (page === "projects") return repo ? ["projects", "project?repo=" + encodeURIComponent(repo)] : ["projects"];
	return [page + "/" + tab];
}
function viewBody(view) {
	const { page, repo, tab } = view;
	if (page === "attention") return attention();
	if (page === "projects") return repo ? project(view) : directory(false);
	const body =
		page === "system"
			? tab === "sources"
				? sources()
				: performancePage(tab)
			: tab === "quality"
				? quality()
				: tab === "spend"
					? budget()
					: models(tab);
	const controls =
		page === "models" && ["quality", "spend"].includes(tab)
			? tabs(
					"range",
					[
						[1, "1D"],
						[7, "7D"],
					],
					range,
				)
			: "";
	return stack(`<div class="split flow">${subnav(view)}${controls}</div>` + body);
}
let asOf, request, timer;
const cache = new Map();
class UnknownProject extends Error {}
async function fetchData(url, signal) {
	const timeout = AbortSignal.timeout(25000);
	const response = await fetch(url, {
		cache: "no-store",
		redirect: "error",
		signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
	});
	if (response.status === 404 && url.startsWith("/dashboard/project?")) throw new UnknownProject();
	if (!response.ok) throw new Error("HTTP " + response.status);
	return response.json();
}
function schedule() {
	clearTimeout(timer);
	if (!document.hidden) timer = setTimeout(() => refresh(), 60000);
}
function display([base, detail], recorded) {
	const names = base.hosts ?? [];
	if (JSON.stringify([...fleet.keys()]) !== JSON.stringify(names)) {
		stopFleet();
		fleet.clear();
	}
	D = { ...base.data, ...detail?.data, live: names, interval: base.interval };
	for (const name of names) {
		const entry = fleet.get(name) ?? {
			history: [],
			live: [],
			status: "Connecting",
		};
		if (recorded !== undefined) entry.historyFailed = !recorded;
		if (recorded) entry.history = recorded.filter((r) => r.host === name);
		fleet.set(name, entry);
	}
	if (D.catalog) D.schema = Object.fromEntries(D.catalog.map((x) => [x.name, x.fields]));
	asOf = Math.min(base.at, detail?.at ?? Infinity);
	now = Date.now();
	today = stamp(now);
	dates = Array.from({ length: 14 }, (_, i) => stamp(now - (14 - i) * day));
	index();
	render();
	void watchFleet();
}
async function refresh(navigate = false) {
	request?.abort();
	clearTimeout(timer);
	if (!navigate && ($("drawer").classList.contains("open") || document.hidden)) {
		schedule();
		return;
	}
	const controller = new AbortController();
	request = controller;
	const hash = location.hash,
		view = parseRoute(hash),
		keys = reads(view);
	$("status").replaceChildren();
	try {
		if (navigate) {
			const cached = keys.map((key) => cache.get(key));
			if (cached.every(Boolean)) display(cached);
			else {
				D = asOf = null;
				render();
			}
		}
		$("app").setAttribute("aria-busy", "true");
		const loadHosts = view.page === "attention" || view.tab === "fleet";
		const [results, recorded] = await Promise.all([
			Promise.all(keys.map((key) => fetchData("/dashboard/" + key, controller.signal))),
			loadHosts ? fetchData("/dashboard/hosts", controller.signal).catch(() => null) : undefined,
		]);
		if (controller.signal.aborted || location.hash !== hash || $("drawer").classList.contains("open")) return;
		display(results, recorded);
		keys.forEach((key, i) => cache.set(key, results[i]));
	} catch (error) {
		if (controller.signal.aborted || location.hash !== hash) return;
		if (error instanceof UnknownProject) {
			for (const key of keys) cache.delete(key);
			D = asOf = null;
			render(notice(`${e(view.repo)} is no longer available. ${navLink("#projects", "Browse projects")}`));
			return;
		}
		console.error("Dashboard update failed", error);
		if ($("loadingView")) $("loadingView").textContent = "Data unavailable.";
		$("status").innerHTML = notice(
			"Update failed. " +
				(asOf ? "Last successful read " + new Date(asOf).toLocaleString() + ". " : "") +
				button("refresh", "Retry", "chip") +
				" " +
				link("/", "Sign in again"),
		);
	} finally {
		if (request === controller) {
			$("app").removeAttribute("aria-busy");
			schedule();
		}
	}
}
function navigate() {
	closeSheet();
	stopFleet();
	$("tooltip").hidden = true;
	word = prWord = scope = "";
	filters.clear();
	qs = pipe = "all";
	mode = "status";
	filter = "active";
	prPage = 0;
	milestone = null;
	window.scrollTo(0, 0);
	return refresh(true);
}
window.addEventListener("hashchange", navigate);
document.addEventListener("visibilitychange", () => {
	if (document.hidden) {
		clearTimeout(timer);
		stopFleet();
	} else {
		void watchFleet();
		void refresh();
	}
});
function render(unavailable) {
	const view = route(),
		{ page } = view;
	const active = document.activeElement,
		focus = active?.id,
		caret = active?.selectionStart,
		reportQuery = $("reportSearch")?.value,
		query = $("sourceSearch")?.value;
	const links = join(Object.entries(pages), ([key, [label, glyph]]) =>
		navLink("#" + key, icon(glyph) + label, "", key === page),
	);
	const clock = asOf ? new Date(asOf).toISOString().slice(11, 16) : "--:--";
	const body =
		unavailable ??
		(D ? viewBody(view) : stack((view.tab ? subnav(view) : "") + '<p class="muted" id="loadingView">Loading…</p>'));
	$("app").innerHTML =
		`<header class="topline"><div class="top">${navLink("#attention", mark + "Quest", "logo")}<nav>${links}</nav>${button("refresh", icon("clock", 14) + " " + clock + " UTC", "clock muted small", "Refresh now · refreshes every minute")}</div></header>
	<main class="shell"><div class="mast">${art}<h1>${pages[page][0]}</h1></div>${body}
	<footer><span>${asOf ? "Updated " + new Date(asOf).toISOString().slice(0, 16).replace("T", " ") + " UTC" : ""}</span>${navLink("#system/sources", "Data sources " + icon("right", 13))}</footer></main>`;
	if (reportQuery && $("reportSearch")) {
		$("reportSearch").value = reportQuery;
		$("reports").innerHTML = supportingReports(reportQuery);
	}
	if (query && $("sourceSearch")) {
		$("sourceSearch").value = query;
		$("catalog").innerHTML = catalog(query);
	}
	if (focus && $(focus)) {
		$(focus).focus({ preventScroll: true });
		if (caret != null) $(focus).setSelectionRange(caret, caret);
	}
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
function showPR(r, n) {
	const p = allP.find((x) => x.r === r && x.n === n);
	const q = p?.q && allQ.find((x) => x.r === r && x.p === p.q);
	const ev = (D.traffic ?? []).filter((x) => x.r === r && x.n === n);
	openSheet(
		repo(r) + " · PR " + n,
		`<h2 id="prTitle">${e(p?.t)}</h2>` +
			(r.includes(" ")
				? ""
				: `<div class="line flow">${prLink(r, n, "GitHub PR")}${p?.q ? fileLink(r, p.q, "Quest") : ""}${link(github(r) + "/pull/" + n + "/checks", "Actions checks")}</div>`) +
			(p
				? panel(
						"Status & structured waits",
						`<div class="stack pad divider"><div class="split flow">${pill(p.last ? e(p.last.s) + (p.inferred ? "*" : "") : status[p.s][0], status[p.s][1])}${p.afk_unsure ? pill("AFK review", "gold") : ""}<span>Review · ${e(p.o || "Not reported")}</span><small>Updated ${age(p.u)} ago</small></div>
 ${p.dropped ? notice("Dropped · " + e(p.drop_reason || "No reason recorded")) : ""}${structuredWaits(p)}</div>`,
					)
				: "") +
			`<div id="prSummary" class="stack">${note("Loading…")}</div>` +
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
	const metrics = (label, values) => {
		const rows = Object.entries(values).filter(([, value]) => value !== "—");
		return rows.length ? panel(label, table(["Measure", "Value"], rows)) : "";
	};
	void Promise.all(["prLifecycle", "prWaits", "prSpend"].map((id) => fetchData("/reports/" + id + "?" + filters())))
		.then(([life, waits, spend]) => {
			const a = life.rows[0],
				w = waits.rows[0],
				c = spend.rows[0];
			if (a) heading.textContent = a.title;
			const cost = (key) => (c[key + "_complete"] === false ? "≥ " : "") + money(c[key]);
			// Outside Projects the drawer has no open-PR list. Landed quests may already be gone from HEAD.
			summary.innerHTML =
				(!p?.q && c?.quest && !w?.merged_at && linkable(r) ? fileLink(r, c.quest, "Quest") : "") +
				(a && w
					? metrics("Lifecycle", {
							Total: ms(w.total_ms),
							Claim: ms(a.claim_ms),
							Implementation: ms(a.implement_ms),
							"Review window": ms(a.review_ms),
							"Review active": ms(a.review_active_ms),
							"Review gaps": ms(a.review_gap_ms),
							"Reviewer sessions (sum)": ms(a.review_session_ms),
							"Post-review": ms(a.post_review_ms),
							"Merge queue": ms(a.queue_ms),
						}) +
						metrics("Overlapping time", {
							Iteration: ms(w.iterate_ms),
							Decisions: ms(w.decision_wait_ms),
							"Person waits": ms(w.person_wait_ms),
							"Queue waits": ms(w.queue_wait_ms),
						})
					: note("No lifecycle recorded.")) +
				(c
					? metrics("Lifetime API cost", {
							PR: cost("spend_usd"),
							Fixes: cost("fix_usd"),
							Total: cost("total_usd"),
						})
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
							`<div class="trace"><div class="split"><b>${e(x.kind)} · ${e(x.status)}</b><small>${ms(x.duration_ms)}</small></div><small>${e(x.at)}${x.end_at ? " → " + e(x.end_at) : ""}</small><p>${e(x.actor)}</p><p class="muted">${e(formatMsText(x.detail))}</p></div>`,
					),
				)
			: empty("No events recorded."),
	);
	void run();
}
function showQuest(q) {
	const [name, c, m] = status[q.s];
	openSheet(
		repo(q.r),
		`<h2>${title(q.t)}</h2><div class="split">${pill(m + " " + name, c)}<small>${e(q.m)} · ${e(q.z)}</small></div>` +
			(q.pr ? panel("Pull request", prList([q.pr])) : "") +
			panel(
				"Quest details",
				`<div class="stack pad divider"><p class="mono muted">${e(q.p)}</p>${q.s === "active" ? "<p>Claimed without a linked open PR. Session activity is unknown.</p>" : ""}
 ${
		q.s === "blocked" || q.dc
			? `<div>${plural(q.dc, "requirement")}</div>${join(q.dep, (x) => {
					const d = allQ.find((a) => a.r === q.r && a.p === x);
					return d
						? button("quest:" + d.id, title(d.t) + " " + icon("chev", 14), "blue")
						: fileLink(q.r, x, e(x));
				})}`
			: ""
 }
 ${q.wc ? '<b class="gold">' + plural(q.wc, "wait") + "</b>" + structuredWaits(q) : ""}
 ${fileLink(q.r, q.p, "Open quest on GitHub")}</div>`,
			),
	);
}
function hostSheet(i, h = hosts[i], work = D.work) {
	const a = work?.filter((x) => x.h === h.h) ?? [],
		last = a.at(-1);
	openSheet(
		"<b>" + e(h.h) + "</b>",
		(i === null
			? note(
					"Heartbeat " +
						age(h.x) +
						" · " +
						num(h.n ?? 0) +
						" sessions · " +
						num(h.r ?? 0) +
						" reviews in 24h",
				) + navLink("#system/fleet", "Fleet", "blue")
			: `<div id="hostDetails" data-index="${i}">${details(h)}</div>`) +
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
				: work
					? empty("No hourly records. Sender heartbeat " + age(h.x) + " ago.")
					: panel(
							"Sender coverage",
							note(
								(h.x ? "Heartbeat " + age(h.x) + " ago" : "No heartbeat") +
									" · " +
									num(h.n) +
									" sessions · " +
									num(h.r) +
									" reviews in 24h",
							),
							navLink("#system/fleet", "Fleet " + icon("right", 13), "blue"),
						)) +
			(route().tab === "commands" ? "" : navLink("#system/commands", "CPU & waits " + icon("right", 13), "chip")),
	);
}

function focusPanel(section) {
	const heading = section.querySelector("h2");
	heading.tabIndex = -1;
	heading.focus({ preventScroll: true });
	section.scrollIntoView();
}

function dispatch(command) {
	if (command === "refresh") return refresh();
	const [key, a, b] = command.split(":");
	$("tooltip").hidden = true;
	if (key === "close") return closeSheet();
	if (key === "hardware") return hardwareSheet(decodeURIComponent(a));
	if (key === "host") return hostSheet(+a);
	if (key === "quest") return showQuest(allQ[a]);
	if (key === "pr") return showPR(decodeURIComponent(a), +b);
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
	switch (key) {
		case "page":
		case "all": {
			const filter = filters.get(a);
			if (key === "page") filter.page = +b;
			else filter.all = !filter.all;
			const focused = document.activeElement?.dataset.do === command;
			render();
			if (focused) focusPanel($(a + "Search").closest("section"));
			return;
		}
		case "range":
			range = +a;
			break;
		case "price":
			price = a;
			break;
		case "closed":
			closedOnly = !closedOnly;
			break;
		case "outcomeGroup":
			outcomeGroup = a;
			break;
		case "filter":
			filter = a;
			break;
		case "mode":
			mode = a;
			break;
		case "pipe":
			pipe = a;
			prPage = 0;
			break;
		case "prPage": {
			prPage = +a;
			$("pullRows").innerHTML = pullRows();
			return focusPanel($("pullRows").parentElement);
		}
		case "expand": {
			const ms = uniq(allQ.map((x) => x.m)).sort(sortMilestones);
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
	for (const [key, f] of filters) {
		if (id === key + "Search" || id === key + "Thin") {
			if (id === key + "Search") f.query = value;
			else f.thin = ev.target.checked;
			f.page = 0;
			render();
			return;
		}
	}
	if (id === "repoSearch") {
		scope = value;
		$("matrix").innerHTML = repositoryTable(false);
	}
	if (id === "questWord") {
		word = value;
		$("questRows").innerHTML = questRows();
	}
	if (id === "prSearch") {
		prWord = value;
		prPage = 0;
		$("pullRows").innerHTML = pullRows();
	}
	if (id === "reportSearch") $("reports").innerHTML = supportingReports(value);
	if (id === "sourceSearch") $("catalog").innerHTML = catalog(value);
});

document.addEventListener("change", (ev) => {
	const { id, value } = ev.target;
	switch (id) {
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
			location.hash = projectHash(value, route().tab);
			return;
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

navigate();
