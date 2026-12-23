import {
	$,
	button,
	chart,
	count,
	day,
	duration,
	e,
	empty,
	fmt,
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
	ratio,
	repo,
	routeHash,
	sections,
	stamp,
	sum,
	table,
	tabs,
	uniq,
	utc,
} from "/display.js";

const art = illustration();
let D, now, today, dates;
let range = 14,
	price = "c",
	scope = "",
	filter = "active",
	showAllHosts = false,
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
	return e(h.label) + (h.latest?.at != null ? ` · ${observationAge(h.latest.at)} ago` : "");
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
function updateFleet() {
	for (const h of hosts) {
		const entry = fleet.get(h.h);
		if (!entry) {
			const record = hardware(h);
			h.label = record ? `Hourly · ${age(record.x)} ago` : "Heartbeat only";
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
					if (Math.abs(jump) >= 30) h.alerts.push(`${k === "c" ? "CPU" : "RAM"} ${jump > 0 ? "+" : ""}${num(jump)} pp`);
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
	const alertsEl = $("alerts");
	if (alertsEl) alertsEl.innerHTML = alertsPanel();
	const cards = $("cards");
	if (cards) cards.innerHTML = liveHostCards();
	if (focus && !document.activeElement?.dataset.do)
		document.querySelector(`[data-do="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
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

const totalOrUnknown = (items, fn = (x) => x) => (items.some((x) => fn(x) != null) ? sum(items, fn) : null);
const time = (x) => String(x ?? "").slice(0, 10);
const inRepo = (a, r) => a.filter((x) => x.r === r);
const ntr = (n, k = "") =>
	n ? `<span class="${k}">${num(n)}</span>` : `<span class="muted">${n == null ? "—" : "0"}</span>`;
const spendKey = () => (price === "c" ? "sub_spent" : "spent");
const priorSpendKey = () => (price === "c" ? "prior_sub_spent" : "prior_spent");
const stack = (x) => `<div class="stack">${x}</div>`;
const notice = (x) => `<div class="notice">${icon("warning", 16)}<span>${x}</span></div>`;
const navLink = (hash, label, cls = "", active = false) =>
	`<a href="${e(hash)}" class="${cls}${active ? " on" : ""}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
const projectHash = (r) => routeHash({ page: "projects", repo: r });
const linkable = (r) => r?.includes("/") && !r.includes(" ");
function projectLink(r) {
	if (!linkable(r)) return repo(r);
	const known = D.repoSummary ?? D.repositories ?? [];
	return known.some((x) => x.r === r) ? navLink(projectHash(r), repo(r)) : link(github(r), repo(r));
}
const prLink = (r, n, label = `#${n}`) => link(`${github(r)}/pull/${n}`, label);
function actionsLink(x) {
	const label = e([x.w, x.j].filter(Boolean).join(" / ") || "Actions");
	return linkable(x.r) ? link(`${github(x.r)}/actions?query=${encodeURIComponent(`workflow:"${x.w}"`)}`, label) : label;
}
const runLink = (x) => link(x.url, e(x.workflow));
const search = (id, ph, v) =>
	`<label class="input">${icon("search", 14)}<input type="search" id="${id}" aria-label="${ph}" placeholder="${ph}" value="${e(v)}"></label>`;
const priceSwitch = () =>
	tabs(
		"price",
		[
			["c", "Subscription est."],
			["a", "API list"],
		],
		price,
	);
const rangeSwitch = () =>
	tabs(
		"range",
		[
			[7, "7D"],
			[14, "14D"],
			[28, "28D"],
		],
		range,
	);
function trend(cur, prev, bad = false) {
	const delta = prev && cur != null ? Math.round(((cur - prev) / prev) * 100) : null;
	return delta == null
		? '<span class="change muted">—</span>'
		: `<span class="change ${delta === 0 ? "muted" : delta > 0 !== bad ? "green" : "red"}">${delta > 0 ? "↗ +" : delta < 0 ? "↘ −" : ""}${Math.abs(delta)}%</span>`;
}
function ppDelta(cur, prev, bad = false) {
	if (cur == null || prev == null) return '<span class="change muted">—</span>';
	const d = Math.round((cur - prev) * 10) / 10;
	if (Math.abs(d) < 0.1) return '<span class="change muted">0 pp</span>';
	const cls = d > 0 !== bad ? "green" : "red";
	return `<span class="change ${cls}">${d > 0 ? "↗ +" : "↘ −"}${Math.abs(d).toFixed(1)} pp</span>`;
}

let hosts = [];
function index() {
	const beats = D.hosts ?? D.beats ?? [];
	hosts = uniq([...(D.expected ?? []), ...D.live, ...beats.map((x) => x.h), ...(D.work ?? []).map((x) => x.h)]).map(
		(h) => ({ ...beats.find((x) => x.h === h), h }),
	);
	updateFleet();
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
const failRate = (x) => {
	const rate = ratio(x.f, x.n);
	return rate >= 50 ? pill(pct(rate), "red") : pct(rate);
};
function sampleAge(x) {
	return fresh(x, 120) ? age(x) : pill(`Stale · ${age(x)}`, "gold");
}

function windowSlice(rows, n = range) {
	return rows.slice(-n);
}
function priorSlice(rows, n = range) {
	return rows.length >= n * 2 ? rows.slice(-n * 2, -n) : [];
}
function grafanaCard({ title, headline, delta, series, labels, color, format, sub = "", href = "" }) {
	const known = series.filter(Number.isFinite);
	const axis =
		labels.length >= 2
			? `<div class="axis"><span>${labels[0]}</span><span>${labels[Math.floor(labels.length / 2)]}</span><span>${labels.at(-1)}</span></div>`
			: "";
	const rangeText = known.length ? `${format(Math.min(...known))} – ${format(Math.max(...known))}` : "No data";
	const head = `<div class="split flow"><div><small>${title}</small><div class="line flow"><span class="focusnum ${color}">${headline}</span>${delta || ""}</div></div><small class="mono">${rangeText}</small></div>`;
	const body = `<div class="pad">${head}<div class="graph">${chart(series, color, true, labels, format)}</div>${axis}${sub ? `<small class="muted">${sub}</small>` : ""}</div>`;
	return href
		? `<section class="surface trend-card"><a class="card-link" href="${e(href)}">${body}</a></section>`
		: `<section class="surface trend-card">${body}</section>`;
}

function alertsPanel() {
	const items = [];
	const alert = (tone, kind, target, detail) =>
		items.push(`<div class="incident">${pill(kind, tone)}<b>${target}</b><span>${detail}</span></div>`);
	const anomalies = D.anomalies ?? {};

	// 1. Spend spike (from shared /api/health spendAnomaly check)
	const sp = anomalies.spend;
	if (sp?.error) alert("gold", "Spend", navLink("#models/spend", "Unavailable"), "Spend anomaly check unavailable");
	else if (sp?.status === "elevated") {
		const top = (sp.topRepos ?? [])
			.slice(0, 2)
			.map((x) => `${e(x.repository.split("/").pop())} ${money(x.spendUsd)}`)
			.join(", ");
		alert(
			"red",
			"Spend spike",
			navLink("#models/spend", `${Number(sp.ratio).toFixed(1)}× baseline`),
			`${money(sp.recent24hUsd)} API in 24h vs ${money(sp.baselineDailyUsd)}/day 7d avg${top ? ` · top: ${top}` : ""}`,
		);
	}

	// 2. Runaway sessions (from shared /api/health runawaySessions check)
	const rw = anomalies.runawaySessions;
	if (rw?.error) alert("gold", "Runaway", navLink("#models/spend", "Unavailable"), "Runaway session check unavailable");
	else if (rw?.sessions?.length) {
		const top = rw.sessions[0];
		alert(
			"red",
			"Runaway",
			navLink("#models/spend", `${num(rw.sessions.length)} session${rw.sessions.length === 1 ? "" : "s"}`),
			`Top: ${money(top.costUsd)} on ${e((top.repository || "").split("/").pop() || top.host)} (${e(top.model || top.harness)} · ${e(top.host)}, ${e(top.role)} threshold ${money(top.thresholdUsd)})`,
		);
	}

	// Unpriced models, whose spend the checks above miss (from shared /api/health unpricedModels check)
	const up = anomalies.unpricedModels;
	if (up?.error) alert("gold", "Unpriced", navLink("#models/spend", "Unavailable"), "Model price check unavailable");
	for (const x of up?.models ?? [])
		alert(
			"red",
			"Unpriced",
			navLink("#models/spend", e(x.model)),
			`${num(x.sessions)} session${x.sessions === 1 ? "" : "s"} in 24h without a catalog price, counted as $0`,
		);

	// Alerts remediation gave up on (from shared /api/health alertEscalations check)
	const al = anomalies.alertEscalations;
	if (al?.error)
		alert("gold", "Escalated", navLink("#system/alerts", "Unavailable"), "Alert escalation check unavailable");
	else if (al?.active)
		alert(
			"red",
			"Escalated",
			navLink("#system/alerts", `${num(al.active)} alert${al.active === 1 ? "" : "s"}`),
			`Latest ${age(al.escalations[0].escalatedAt)} ago: ${e(al.escalations[0].title)}`,
		);

	// 3. Escape rate regression (from shared /api/health escapeRate check: 7d vs prior 21d)
	const er = anomalies.escapeRate;
	if (er?.error) alert("gold", "Escapes", navLink("#models/quality", "Unavailable"), "Escape rate check unavailable");
	else if (er?.status === "degraded" && er.recent7d?.rate != null && er.baseline21d?.rate != null) {
		const r7 = er.recent7d.rate * 100,
			rBase = er.baseline21d.rate * 100;
		const top = (er.topRepos ?? [])
			.slice(0, 2)
			.map((x) => `${e(x.repository.split("/").pop())} (${num(x.escaped)})`)
			.join(", ");
		alert(
			"red",
			"Escape spike",
			navLink("#models/quality", pct(r7)),
			`${num(er.recent7d.escaped)}/${num(er.recent7d.merged)} merges in 7d vs ${pct(rBase)} 21d baseline (+${(r7 - rBase).toFixed(1)} pp)${top ? ` · ${top}` : ""}`,
		);
	}

	// 4. Model throughput degradation
	if (D.modelThroughput === null)
		alert("gold", "Throughput", navLink("#models/health", "Models"), "Model throughput check unavailable");
	for (const x of D.modelThroughput ?? [])
		if (x.degraded)
			alert(
				"red",
				"Model slow",
				navLink("#models/health", e(x.m)),
				`${num(x.rt)} tok/s vs ${num(x.bt)} baseline · p50 ${x.rp == null ? "—" : duration(x.rp / 1000)}`,
			);

	// 5. CI regressions (failing ≥50% or sustained perf regression ≥25% of runs with ≥3 hits)
	const ciRows = D.ciFailing ?? [];
	if (ciRows.length) {
		const failingJobs = ciRows.filter((x) => x.n >= 3 && x.f > 0 && x.f * 2 >= x.n).length;
		const regressedJobs = ciRows.filter((x) => x.n >= 3 && x.b >= 3 && x.b * 4 >= x.n).length;
		const repos = uniq(ciRows.map((x) => x.r));
		alert(
			failingJobs ? "red" : "gold",
			"CI",
			navLink("#system/ci", `${num(ciRows.length)} job${ciRows.length === 1 ? "" : "s"}`),
			`${num(failingJobs)} failing (≥50%), ${num(regressedJobs)} perf-regressed across ${num(repos.length)} repos (${e(
				repos
					.slice(0, 3)
					.map((r) => r.split("/").pop())
					.join(", "),
			)}${repos.length > 3 ? "…" : ""})`,
		);
	}

	// Red default-branch workflows (from shared /api/health workflowRedStreaks check, longest red first)
	if (D.redStreaks === null)
		alert("gold", "Red workflow", navLink("#system/ci", "Unavailable"), "Workflow red-streak check unavailable");
	else if (D.redStreaks?.length)
		alert(
			"red",
			"Red workflow",
			navLink("#system/ci", `${num(D.redStreaks.length)} workflow${D.redStreaks.length === 1 ? "" : "s"}`),
			`Longest: ${D.redStreaks
				.slice(0, 3)
				.map((x) => `${e(x.repository.split("/").pop())} ${runLink(x)} (${num(x.failures)}× over ${age(x.redSince)})`)
				.join(", ")}${D.redStreaks.length > 3 ? "…" : ""}`,
		);

	// 6. Cache hit rate drop (from shared /api/health cacheHitRate check: 6h vs prior 7d, remote + host)
	const ch = anomalies.cacheHitRate;
	if (ch?.error) alert("gold", "Cache", navLink("#system/caches", "Unavailable"), "Cache hit check unavailable");
	else if (ch && ch.ok === false) {
		const parts = [
			ch.remote && !ch.remote.ok
				? `remote ${pct(ch.remote.recent.rate * 100)} vs ${pct(ch.remote.baseline.rate * 100)}`
				: "",
			ch.host && !ch.host.ok ? `host ${pct(ch.host.recent.rate * 100)} vs ${pct(ch.host.baseline.rate * 100)}` : "",
		].filter(Boolean);
		alert(
			"gold",
			"Cache drop",
			navLink("#system/caches", "Task cache"),
			`6h hit rate vs 7d baseline: ${parts.join(" · ")}`,
		);
	}

	// 7. Queue stalls / drops (consolidated with actionable PR names)
	const qRows = D.queueBacklogs ?? [];
	if (qRows.length) {
		const stale = qRows.filter((x) => !x.n && x.stale);
		const deep = qRows.filter((x) => !x.n && !x.stale);
		const dropped = qRows.filter((x) => x.n);
		const droppedNames = dropped
			.slice(0, 3)
			.map((x) => `${prLink(x.r, x.n, `${e(x.r.split("/").pop())}#${x.n}`)}${x.reason ? ` (${e(x.reason)})` : ""}`)
			.join(", ");
		const parts = [
			stale.length ? `${num(stale.length)} stale queue${stale.length === 1 ? "" : "s"}` : "",
			deep.length ? `${num(deep.length)} deep backlog${deep.length === 1 ? "" : "s"}` : "",
			dropped.length
				? `${num(dropped.length)} dropped PR${dropped.length === 1 ? "" : "s"}: ${droppedNames}${dropped.length > 3 ? "…" : ""}`
				: "",
		].filter(Boolean);
		alert(
			stale.length ? "red" : "gold",
			"Queue",
			navLink(
				"#system/ci",
				stale.length
					? `${num(stale.length)} stale`
					: dropped.length
						? `${num(dropped.length)} dropped`
						: `${num(deep.length)} deep`,
			),
			parts.join(" · "),
		);
	}

	// 7. Expected hosts down/stale (ignore retired/informational hosts)
	const expectedSet = new Set(D.expected ?? []);
	for (const [i, h] of hosts.entries()) {
		if (!expectedSet.has(h.h)) continue;
		const alerts = [...(h.alerts ?? [])];
		if (h.s === "missing" || h.s === "stale" || h.s === "no heartbeat")
			alerts.unshift(h.x ? `Last heartbeat ${age(h.x)} ago` : "Missing heartbeat");
		if (alerts.length) alert("red", "Host", button(`host:${i}`, e(h.h), "blue"), e(alerts.join(" · ")));
	}

	// 8. Telemetry gaps
	if (D.gaps === null) alert("gold", "Telemetry", navLink("#system/sources", "Sources"), "Stream health unavailable");
	else if (D.gaps?.length)
		alert(
			"gold",
			"Telemetry",
			navLink("#system/sources", `${num(D.gaps.length)} stream gap${D.gaps.length === 1 ? "" : "s"}`),
			D.gaps.map((x) => `${e(x.s)} (${e(x.st)})`).join(" · "),
		);

	if (!items.length)
		return `<div class="surface alert-ok"><span class="green line">${icon("check", 16)}<b>All systems nominal</b></span><small>No active spend spikes, escape regressions, model slowdowns, or host outages.</small></div>`;
	return panel(`${icon("warning")}Active regressions & alerts ${count(items.length)}`, items.join(""));
}

function redStreaksPanel() {
	if (D.redStreaks === null) return panel("Red workflows", note("Workflow red-streak check unavailable."));
	if (!D.redStreaks?.length) return "";
	return panel(
		`Red default-branch & scheduled workflows ${count(D.redStreaks.length)}`,
		table(
			["Repository", "Workflow · latest failure", "Trigger", "Failed runs", "Red for", "Repository's open red quests"],
			D.redStreaks.map((x) => [
				projectLink(x.repository),
				runLink(x),
				e(x.event),
				ntr(x.failures, "red"),
				age(x.redSince),
				x.redQuests.map((q) => (q.url ? link(q.url, e(q.title)) : e(q.title))).join(", ") || "—",
			]),
		),
	);
}

const actionable = (x) =>
	!x.archived && (x.imports > 0 || x.maintainer_waiting > 0 || x.ready > 0 || x.merging > 0 || x.draft > 0);
const activeRepo = (x) => !x.archived && (actionable(x) || x.merged > 0 || x.escaped > 0 || x.spent > 0);

function backlogStrip(repos) {
	const totals = {
		imports: sum(repos, (x) => x.imports),
		decisions: sum(repos, (x) => x.maintainer_waiting),
		ready: sum(repos, (x) => x.ready),
		draft: sum(repos, (x) => x.draft),
		merging: sum(repos, (x) => x.merging),
	};
	const kpi = (label, value, tone, hintText) =>
		`<div class="kpi"><small>${label}</small><b class="${value ? tone : "muted"}">${num(value)}</b>${hintText ? `<code class="hint">${e(hintText)}</code>` : ""}</div>`;
	return `<div class="surface kpis">
		${kpi("Untriaged issues", totals.imports, "gold", "/quest-import")}
		${kpi("Needs decision", totals.decisions, "red", "/quest-yolo")}
		${kpi("Ready PRs", totals.ready, "blue", "/quest-yolo")}
		${kpi("Draft PRs", totals.draft, "violet", "")}
		${kpi("Merging", totals.merging, "green", "")}
	</div>`;
}

function repoBacklogTable(rows) {
	const hasUnseeded = rows.some((x) => x.seeded == null);
	return (
		table(
			[
				"Repository",
				"Untriaged",
				"Needs decision",
				"Ready PRs",
				"Draft",
				"Merging",
				"Merges · 7d",
				"Escape % · 7d",
				price === "c" ? "Est. spend · 7d" : "API · 7d",
			],
			rows.map((x) => {
				const esc7 = ratio(x.escaped, x.merged);
				const escPrior = ratio(x.prior_escaped, x.prior_merged);
				const regressed =
					x.merged >= 5 && esc7 != null && escPrior != null && esc7 >= escPrior * 1.5 && esc7 - escPrior >= 3;
				return [
					navLink(projectHash(x.r), repo(x.r) + (x.archived ? " <small>Archived</small>" : "")),
					x.imports
						? link(
								`${github(x.r)}/issues?q=is%3Aopen+is%3Aissue+-label%3Aquest`,
								`<span class="gold">${num(x.imports)}</span>`,
							)
						: '<span class="muted">0</span>',
					ntr(x.maintainer_waiting, "red"),
					x.ready
						? link(
								`${github(x.r)}/pulls?q=is%3Apr+is%3Aopen+draft%3Afalse`,
								`<span class="blue">${num(x.ready)}</span>`,
							)
						: '<span class="muted">0</span>',
					x.draft
						? link(`${github(x.r)}/pulls?q=is%3Apr+is%3Aopen+draft%3Atrue`, num(x.draft))
						: '<span class="muted">0</span>',
					ntr(x.merging, "green"),
					num(x.merged),
					esc7 == null
						? '<span class="muted">—</span>'
						: `${regressed ? pill(pct(esc7), "red") : pct(esc7)} ${ppDelta(esc7, escPrior, true)}`,
					`${money(x[spendKey()])} ${trend(x[spendKey()], x[priorSpendKey()], true)}`,
				];
			}),
			"compact",
		) +
		(hasUnseeded ? note("Untriaged counts for unseeded repositories reflect webhook-touched open issues only.") : "")
	);
}

function overviewTrendGrid(pulse, ciRows, cacheRows) {
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x));
	const sk = spendKey();
	const spendSeries = cur.map((x) => x[sk]);
	const spendCur = totalOrUnknown(cur, (x) => x[sk]);
	const spendPrev = totalOrUnknown(prev, (x) => x[sk]);

	const mergeSeries = cur.map((x) => x.merged);
	const mergeCur = sum(cur, (x) => x.merged);
	const mergePrev = sum(prev, (x) => x.merged);

	const escapeRateSeries = cur.map((x) => (x.merged > 0 ? ratio(x.escaped, x.merged) : null));
	const escCur = ratio(
		sum(cur, (x) => x.escaped),
		mergeCur,
	);
	const escPrev = ratio(
		sum(prev, (x) => x.escaped),
		mergePrev,
	);

	const cpmSeries = cur.map((x) => (x.merged > 0 && x[sk] != null ? x[sk] / x.merged : null));
	const cpmCur = mergeCur > 0 && spendCur != null ? spendCur / mergeCur : null;
	const cpmPrev = mergePrev > 0 && spendPrev != null ? spendPrev / mergePrev : null;

	const ciCur = windowSlice(ciRows),
		ciPrev = priorSlice(ciRows),
		ciLabels = ciCur.map((x) => fmt(x.x));
	const ciSeries = ciCur.map((x) => (x.n > 0 ? ratio(x.f, x.n) : null));
	const ciRateCur = ratio(
		sum(ciCur, (x) => x.f),
		sum(ciCur, (x) => x.n),
	);
	const ciRatePrev = ratio(
		sum(ciPrev, (x) => x.f),
		sum(ciPrev, (x) => x.n),
	);

	const cards = [
		grafanaCard({
			title: price === "c" ? `Est. spend · ${range}d` : `API spend · ${range}d`,
			headline: money(spendCur),
			delta: trend(spendCur, spendPrev, true),
			series: spendSeries,
			labels,
			color: "gold",
			format: money,
			href: "#models/spend",
		}),
		grafanaCard({
			title: `Merges · ${range}d`,
			headline: num(mergeCur),
			delta: trend(mergeCur, mergePrev, false),
			series: mergeSeries,
			labels,
			color: "green",
			format: num,
			href: "#models/quality",
		}),
		grafanaCard({
			title: `Escape rate · ${range}d`,
			headline: pct(escCur),
			delta: ppDelta(escCur, escPrev, true),
			series: escapeRateSeries,
			labels,
			color: "red",
			format: pct,
			sub: `${num(sum(cur, (x) => x.escaped))} escaped / ${num(mergeCur)} merges`,
			href: "#models/quality",
		}),
		grafanaCard({
			title: `Cost / merge · ${range}d`,
			headline: money(cpmCur),
			delta: trend(cpmCur, cpmPrev, true),
			series: cpmSeries,
			labels,
			color: "violet",
			format: money,
			href: "#models/spend",
		}),
		grafanaCard({
			title: `CI failure rate · ${range}d`,
			headline: pct(ciRateCur),
			delta: ppDelta(ciRateCur, ciRatePrev, true),
			series: ciSeries,
			labels: ciLabels,
			color: "red",
			format: pct,
			sub: `${num(sum(ciCur, (x) => x.f))} failed / ${num(sum(ciCur, (x) => x.n))} runs`,
			href: "#system/ci",
		}),
	];

	if (cacheRows) {
		const caCur = windowSlice(cacheRows),
			caPrev = priorSlice(cacheRows),
			caLabels = caCur.map((x) => fmt(x.x));
		const caSeries = caCur.map((x) => {
			const tot = Number(x.h) + Number(x.m);
			return tot > 0 ? ratio(x.h, tot) : null;
		});
		const caHitCur = sum(caCur, (x) => x.h),
			caTotCur = caHitCur + sum(caCur, (x) => x.m);
		const caHitPrev = sum(caPrev, (x) => x.h),
			caTotPrev = caHitPrev + sum(caPrev, (x) => x.m);
		const caRateCur = ratio(caHitCur, caTotCur);
		const caRatePrev = ratio(caHitPrev, caTotPrev);
		cards.push(
			grafanaCard({
				title: `Task cache hit rate · ${range}d`,
				headline: pct(caRateCur),
				delta: ppDelta(caRateCur, caRatePrev, false),
				series: caSeries,
				labels: caLabels,
				color: "blue",
				format: pct,
				sub: `${num(caHitCur)} hits / ${num(caTotCur)} lookups`,
				href: "#system/caches",
			}),
		);
	}
	return `<div class="trends">${cards.join("")}</div>`;
}

function attention() {
	const activeRepos = (D.repoSummary ?? []).filter((x) => !x.archived);
	const backlogRepos = activeRepos
		.filter(actionable)
		.sort(
			(a, b) =>
				b.maintainer_waiting + b.ready + b.imports - (a.maintainer_waiting + a.ready + a.imports) ||
				b.merged - a.merged,
		);
	const rangeNote = range <= 14 ? `Complete UTC days · vs prior ${range}d` : `Complete UTC days · ${range}d window`;
	const controls = `<div class="split flow"><div class="line flow">${rangeSwitch()}${priceSwitch()}</div><small>${rangeNote}</small></div>`;
	return stack(
		`<div id="alerts">${alertsPanel()}</div>` +
			controls +
			overviewTrendGrid(D.pulse ?? [], D.ciTrend ?? [], D.cacheTrend ?? []) +
			backlogStrip(activeRepos) +
			panel(
				navLink("#projects", `Actionable backlog ${count(backlogRepos.length)} ${icon("right")}`),
				backlogRepos.length ? repoBacklogTable(backlogRepos) : empty("No untriaged issues or open PRs."),
				`<small>Repos with untriaged issues or open PRs · click a repo for trends</small>`,
			),
	);
}

function directory() {
	const tools = `<div class="line flow">${priceSwitch()}${search("repoSearch", "Search repositories", scope)}${tabs(
		"filter",
		[
			["active", "Active"],
			["all", "All"],
			["archived", "Archived"],
		],
		filter,
	)}</div>`;
	return stack(
		backlogStrip((D.repoSummary ?? []).filter((x) => !x.archived)) +
			panel("Repositories", `<div id="matrix">${repositoryTable()}</div>`, tools) +
			(D.releases?.length ? releasesPanel(D.releases) : ""),
	);
}
function repositoryTable() {
	const rows = (D.repoSummary ?? [])
		.filter(
			(x) =>
				(filter === "all" || (filter === "active" ? activeRepo(x) : x.archived)) &&
				x.r.toLowerCase().includes(scope.toLowerCase()),
		)
		.sort(
			(a, b) =>
				b.maintainer_waiting + b.ready + b.imports - (a.maintainer_waiting + a.ready + a.imports) ||
				b.merged - a.merged,
		);
	return repoBacklogTable(rows);
}
function releasesPanel(list) {
	return panel(
		`Lagging upstream releases ${count(list.length)}`,
		table(
			["Upstream", "Latest stable", "Consumer", "Input", "Lag"],
			list.map((r) => [
				e(r.upstream_repository),
				link(`${github(r.upstream_repository)}/releases/tag/${encodeURIComponent(r.tag)}`, e(r.tag)),
				e(r.repository),
				e(r.input_name),
				pill(duration(Number(r.lag_seconds)), "gold"),
			]),
		),
	);
}

function repoSelect(selected) {
	const list = (D.allRepos ?? []).filter((x) => !x.archived || x.r === selected);
	return `<select id="repoSelect" aria-label="Repository">${join(
		list,
		(x) =>
			`<option value="${e(x.r)}" ${x.r === selected ? "selected" : ""}>${e(x.r)}${x.archived ? " · archived" : ""}</option>`,
	)}</select>`;
}
function project(view) {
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

function modelSpend() {
	const names = uniq((D.shifts ?? []).map((x) => x.m)),
		d14 = dates.slice(-14),
		rows = names
			.map((m) => {
				const z = D.shifts.filter((x) => x.m === m);
				return {
					m,
					a: totalOrUnknown(z, (x) => x[price]),
					s: d14.map((x) =>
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
		"Spend by model · 14d",
		rows.length
			? table(
					["Model", '<span class="trend-label">14d trend</span>', "7 days", "Prior 7 days", "Change"],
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

function spendTab() {
	const pulse = D.pulse ?? [];
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x)),
		sk = spendKey();
	const spendCur = totalOrUnknown(cur, (x) => x[sk]),
		spendPrev = totalOrUnknown(prev, (x) => x[sk]);
	const mergeCur = sum(cur, (x) => x.merged),
		mergePrev = sum(prev, (x) => x.merged);
	const sessCur = sum(cur, (x) => x.sessions),
		sessPrev = sum(prev, (x) => x.sessions);
	const cpmCur = mergeCur > 0 && spendCur != null ? spendCur / mergeCur : null;
	const cpmPrev = mergePrev > 0 && spendPrev != null ? spendPrev / mergePrev : null;

	const sliceByDate = (arr, n = range) => arr.filter((x) => time(x.x) >= dates.at(-n) && time(x.x) < today);
	const pricedHere = sliceByDate(D.prices ?? [], range);
	const incompleteCount = sum(pricedHere, (x) => x.i);
	const unmappedUsd = sum(pricedHere, (x) => x.un);
	const pricingWarning =
		incompleteCount > 0 || unmappedUsd > 0
			? notice(
					[
						incompleteCount > 0
							? `${num(incompleteCount)} session${incompleteCount === 1 ? "" : "s"} had incomplete pricing (lower bound)`
							: "",
						unmappedUsd > 0 ? `${money(unmappedUsd)} unmapped API value excluded from Est. spend` : "",
					]
						.filter(Boolean)
						.join(" · "),
				)
			: "";
	const repoRows = (D.repositories ?? [])
		.map(({ r }) => {
			const series = inRepo(D.prices ?? [], r);
			const here = sliceByDate(series, range);
			const prior = range <= 14 ? sliceByDate(series, range * 2).filter((x) => !here.includes(x)) : [];
			const merged = sum(sliceByDate(inRepo(D.changes ?? [], r), range), (z) => z.m);
			const spend = totalOrUnknown(here, (z) => z[price]);
			return { r, here, prior, merged, spend };
		})
		.filter((x) => x.here.length)
		.sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0));

	const wasted = D.wastedTrend ?? [];
	const wKey = price === "c" ? "sub_wasted_usd" : "wasted_usd";

	return stack(
		`<div class="split flow"><div class="line flow">${rangeSwitch()}${priceSwitch()}</div><small>${range <= 14 ? `Complete UTC days · vs prior ${range}d` : `Complete UTC days · ${range}d window`}</small></div>` +
			pricingWarning +
			`<div class="trends">
				${grafanaCard({
					title: price === "c" ? `Est. spend · ${range}d` : `API spend · ${range}d`,
					headline: money(spendCur),
					delta: trend(spendCur, spendPrev, true),
					series: cur.map((x) => x[sk]),
					labels,
					color: "gold",
					format: money,
				})}
				${grafanaCard({
					title: `Cost / merge · ${range}d`,
					headline: money(cpmCur),
					delta: trend(cpmCur, cpmPrev, true),
					series: cur.map((x) => (x.merged > 0 && x[sk] != null ? x[sk] / x.merged : null)),
					labels,
					color: "violet",
					format: money,
				})}
				${grafanaCard({
					title: `Sessions · ${range}d`,
					headline: num(sessCur),
					delta: trend(sessCur, sessPrev, false),
					series: cur.map((x) => x.sessions),
					labels,
					color: "blue",
					format: num,
				})}
			</div>` +
			modelSpend() +
			panel(
				`Spend by repository · ${range}d`,
				table(
					["Repository", "Est. spend", "API value", "Merged", "Cost / merge", "Change"],
					repoRows.map((p) => [
						projectLink(p.r),
						p.here.some((x) => x.c != null) ? money(sum(p.here, (x) => x.c)) : "—",
						money(sum(p.here, (x) => x.a)),
						num(p.merged),
						p.merged && p.spend != null ? money(p.spend / p.merged) : "—",
						trend(
							p.spend,
							totalOrUnknown(p.prior, (x) => x[price]),
							true,
						),
					]),
				),
			) +
			(D.runaways?.sessions?.length
				? panel(
						"Runaway sessions · last 1h (≥ role's 28-day and shared 7-day p98)",
						table(
							["Repository", "Host", "Harness / Model", "Role", "Duration", "Threshold", "API spend"],
							D.runaways.sessions.map((x) => [
								projectLink(x.repository),
								e(x.host),
								e(x.model ? `${x.harness} · ${x.model}` : x.harness),
								e(x.role),
								duration(x.durationMs / 1000),
								money(x.thresholdUsd),
								pill(money(x.costUsd), "red"),
							]),
						),
					)
				: "") +
			(D.activePulls?.length
				? panel(
						"Highest-spend open PRs (visibility watchlist)",
						table(
							["Repository", "PR", "Size", "Activity", "API spend"],
							D.activePulls.map((x) => [
								projectLink(x.r),
								prLink(x.r, x.n, `#${x.n} ${e(x.t || "").slice(0, 56)}`),
								e(x.z || "—"),
								x.active ? pill("Active", "gold") : '<span class="muted">Idle</span>',
								money(x.a),
							]),
						) +
							note(
								"Non-coordinator lifetime API spend on open PRs. Spend is monitored via alerts rather than blocked by a cap.",
							),
					)
				: "") +
			(wasted.length
				? panel(
						"Wasted spend on closed-unmerged PRs · weekly",
						table(
							["Week of", "Closed unmerged", "Merged", price === "c" ? "Est. wasted" : "API wasted"],
							wasted.map((x) => [e(x.week), num(x.closed_prs), num(x.merged_prs), money(x[wKey])]),
						),
					)
				: "") +
			(D.costs?.length
				? panel(
						"Most expensive merges · trailing 7d",
						table(
							["Repository", "PR", "Original", "Later fixes", "Total API"],
							D.costs.map((x) => [
								projectLink(x.r),
								prLink(x.r, x.n),
								money(x.a),
								money(x.f),
								money(x.c) + (x.ok ? "" : " *"),
							]),
						),
					)
				: ""),
	);
}

function qualityTab() {
	const pulse = D.pulse ?? [];
	const cur = windowSlice(pulse),
		prev = priorSlice(pulse),
		labels = cur.map((x) => fmt(x.x));
	const mCur = sum(cur, (x) => x.merged),
		eCur = sum(cur, (x) => x.escaped);
	const mPrev = sum(prev, (x) => x.merged),
		ePrev = sum(prev, (x) => x.escaped);
	const rCur = ratio(eCur, mCur),
		rPrev = ratio(ePrev, mPrev);

	const byRepo = D.escapesByRepo ?? [];
	const finderCur = windowSlice(D.escapesTrend ?? []);
	const finderTot = {
		people: sum(finderCur, (x) => x.people),
		checks: sum(finderCur, (x) => x.checks),
		reviewers: sum(finderCur, (x) => x.reviewers),
		other: sum(finderCur, (x) => x.other),
	};

	return stack(
		`<div class="split flow">${rangeSwitch()}<small>Discovery date · complete UTC days</small></div>` +
			`<div class="pair">
				${grafanaCard({
					title: `Escape rate · ${range}d`,
					headline: pct(rCur),
					delta: ppDelta(rCur, rPrev, true),
					series: cur.map((x) => (x.merged > 0 ? ratio(x.escaped, x.merged) : null)),
					labels,
					color: "red",
					format: pct,
					sub: `${num(eCur)} escaped / ${num(mCur)} merges`,
				})}
				${grafanaCard({
					title: `Escaped bugs / day · ${range}d`,
					headline: num(eCur),
					delta: trend(eCur, ePrev, true),
					series: cur.map((x) => x.escaped),
					labels,
					color: "gold",
					format: num,
					sub: `People ${num(finderTot.people)} · Checks ${num(finderTot.checks)} · Reviewers ${num(finderTot.reviewers)}`,
				})}
			</div>` +
			panel(
				"Escapes by repository · 7d vs prior 7d",
				table(
					["Repository", "7d escapes", "7d merges", "7d escape %", "vs prior 7d", "People", "Checks", "Reviewers"],
					byRepo.map((x) => {
						const rate7 = ratio(x.e7, x.m7);
						const ratePrior = ratio(x.e_prior, x.m_prior);
						return [
							projectLink(x.r),
							ntr(x.e7, "red"),
							num(x.m7),
							pct(rate7),
							ppDelta(rate7, ratePrior, true),
							num(x.people),
							num(x.checks),
							num(x.reviewers),
						];
					}),
				),
			),
	);
}

function modelHealthTab() {
	const sparkline = (x) => {
		const values = new Map(
			(x.trend ?? []).map(([at, value]) => [Math.floor(utc(at) / (day / 24)), value == null ? null : Number(value)]),
		);
		const end = Math.floor(now / (day / 24));
		return chart(
			Array.from({ length: 168 }, (_, i) => values.get(end - 167 + i) ?? null),
			"blue",
		);
	};
	const tpRows = D.throughput ?? [];
	const throughputPanel = panel(
		"Model throughput & latency · 2h vs prior 7d",
		D.throughput === null
			? empty("Model throughput unavailable.")
			: tpRows.length
				? table(
						[
							"Model",
							'<span class="trend-label">7d hourly</span>',
							"Status",
							"Recent tok/s",
							"Baseline",
							"p50 / p90",
							"Baseline p50 / p90",
							"Freshness",
						],
						tpRows.map((x) => [
							e(x.m),
							`<div class="mini">${sparkline(x)}</div>`,
							x.degraded
								? pill("Degraded", "red")
								: x.status === "insufficient-data"
									? pill("Low sample", "muted")
									: pill("OK", "green"),
							num(x.rt),
							num(x.bt),
							`${duration(x.rp == null ? null : x.rp / 1000)} / ${duration(x.r90 == null ? null : x.r90 / 1000)}`,
							`${duration(x.bp == null ? null : x.bp / 1000)} / ${duration(x.b90 == null ? null : x.b90 / 1000)}`,
							x.fresh ? age(x.fresh) : "—",
						]),
					)
				: empty("No model throughput data."),
	);

	// Compact A/B experiments table with sample targets & ETAs
	const observed = new Map((D.experiments ?? []).map((x) => [x.cell, x]));
	const expRows = (D.designs ?? []).map((design) => {
		const obs = observed.get(design.cell) ?? {};
		const ctrl = observed.get(`arm:${design.cohort}:${design.control}`);
		const isCtrl = design.arm === design.control;
		const costKey = design.surface === "writer" ? "mean_usd" : "per_pr_usd";
		const cost = obs[costKey];
		const deltaCost = !isCtrl && cost != null && ctrl?.[costKey] != null ? cost - ctrl[costKey] : null;
		const target = obs.target_prs;
		const progress = target ? `${num(obs.merged_prs ?? 0)} / ${num(target)}` : num(obs.prs ?? 0);
		const eta = design.ended
			? pill(`Ended ${design.ended}`, "muted")
			: obs.eta_at
				? utc(obs.eta_at) <= now
					? pill("Ready", "green")
					: fmt(time(obs.eta_at))
				: "—";
		return [
			e(design.cohort),
			e(design.surface),
			`${e(design.label)} (${e(design.arm)}${isCtrl ? " · ctrl" : ""})`,
			progress,
			eta,
			obs.merged_7d ? `${pct(obs.escape_7d_pct)} (${num(obs.escaped_7d)}/${num(obs.merged_7d)})` : "—",
			money(cost),
			deltaCost == null
				? "—"
				: `<span class="${deltaCost <= 0 ? "green" : "red"}">${deltaCost > 0 ? "+" : "−"}${money(Math.abs(deltaCost))}</span>`,
		];
	});
	const expPanel = expRows.length
		? panel(
				"A/B experiments",
				table(
					["Experiment", "Surface", "Arm", "Merged / target", "ETA", "7d escape %", "API / PR", "Δ vs control"],
					expRows,
				),
			)
		: "";

	const mixPanel = panel(
		"Top active models · 14d (≥10 sessions)",
		table(
			["Model", "Effort", "Sessions", "Est. cost", "API value"],
			(D.models ?? []).map((x) => [e(x.m), e(x.e || "—"), num(x.n), money(x.c), money(x.a)]),
		),
	);

	return stack(throughputPanel + expPanel + mixPanel);
}

function benchmarkTone(x) {
	const text = `${x.m || ""} ${x.u || ""}`.toLowerCase();
	const higherBetter =
		/\b(fps|frames|mib\/s|mb\/s|gb\/s|kb\/s|ops\/s|tok\/s|mib_per_s|mb_per_s|gb_per_s|ops_per_s|throughput|bandwidth|delivered|hit_rate|rate)\b/.test(
			text,
		);
	if (higherBetter) return { tone: x.b < 0 ? "red" : "green", regressed: x.b < 0 };
	const lowerBetter =
		/(?<!\/)\b(ms|ns|us|µs|s|sec|seconds|bytes|kb|mb|mib|gib|instructions|cycles|allocs|latency|duration|time|mem|rss|peak)\b/.test(
			text,
		);
	if (lowerBetter) return { tone: x.b > 0 ? "red" : "green", regressed: x.b > 0 };
	return { tone: "muted", regressed: false };
}

function ciTab() {
	const ciRows = D.ciTrend ?? [];
	const cur = windowSlice(ciRows),
		prev = priorSlice(ciRows);
	const rateCur = ratio(
		sum(cur, (x) => x.f),
		sum(cur, (x) => x.n),
	);
	const ratePrev = ratio(
		sum(prev, (x) => x.f),
		sum(prev, (x) => x.n),
	);
	const qTrend = D.queueTrend ?? [];

	return stack(
		`<div class="split flow">${rangeSwitch()}<small>Complete UTC days</small></div>` +
			`<div class="pair">
				${grafanaCard({
					title: `CI failure rate · ${range}d`,
					headline: pct(rateCur),
					delta: ppDelta(rateCur, ratePrev, true),
					series: cur.map((x) => (x.n > 0 ? ratio(x.f, x.n) : null)),
					labels: cur.map((x) => fmt(x.x)),
					color: "red",
					format: pct,
					sub: `${num(sum(cur, (x) => x.f))} failed / ${num(sum(cur, (x) => x.n))} runs`,
				})}
				${grafanaCard({
					title: "Merge queue p95 wait · 14d",
					headline: duration(qTrend.map((x) => (x.w == null ? null : x.w / 1000)).findLast(Number.isFinite)),
					series: qTrend.map((x) => (x.w == null ? null : x.w / 1000)),
					labels: qTrend.map((x) => fmt(x.x)),
					color: "gold",
					format: duration,
					sub: "Peak p95 queue wait across branches",
				})}
			</div>` +
			(D.queueBacklogs?.length
				? panel(
						`Queue stalls, backlogs & dropped PRs ${count(D.queueBacklogs.length)}`,
						table(
							["Repository", "Branch", "Item", "Reason / depth", "When"],
							D.queueBacklogs.map((x) => [
								projectLink(x.r),
								e(x.base || "—"),
								x.n ? prLink(x.r, x.n) : x.stale ? pill("Stale queue", "red") : pill("Deep backlog", "gold"),
								x.n ? e(x.reason || "Dropped") : x.stale ? "No fresh snapshot" : `${num(x.depth)} queued`,
								x.x ? `${age(x.x)} ago` : "—",
							]),
						),
					)
				: "") +
			redStreaksPanel() +
			panel(
				"Failing & perf-regressed CI jobs · 7d",
				D.ci?.length
					? table(
							["Repository", "Workflow / job", "Runs", "Failures", "Fail %", "Regressed", "p95 wall", "CPU h"],
							D.ci.map((x) => [
								projectLink(x.r),
								actionsLink(x),
								num(x.n),
								ntr(x.f, "red"),
								failRate(x),
								ntr(x.b, "gold"),
								duration(x.t == null ? null : x.t / 1000),
								num(x.h),
							]),
						)
					: `<div class="line green pad divider">${icon("check")} No CI failures (≥50%) or perf regressions in the last 7 days.</div>`,
			) +
			(D.benchmark?.length
				? panel(
						"Benchmark changes · 7d",
						table(
							["Repo", "Benchmark", "Metric", "Value", "Change"],
							[...D.benchmark]
								.sort(
									(a, b) =>
										Number(benchmarkTone(b).regressed) - Number(benchmarkTone(a).regressed) ||
										Math.abs(b.b) - Math.abs(a.b),
								)
								.map((x) => {
									const { tone } = benchmarkTone(x);
									return [
										projectLink(x.r),
										`<span class="smooth block" data-tip="${e(x.t)}">${e(x.t)}</span>`,
										e(x.m),
										`${num(x.v)} ${e(x.u)}`,
										pill((x.b > 0 ? "+" : "") + pct(x.b), tone),
									];
								}),
						),
					)
				: "") +
			(D.flakes?.length
				? panel(
						"Flaky tests · 7d",
						table(
							["Repo", "Test", "Flaky / runs"],
							D.flakes.map((x) => [projectLink(x.r), e(x.t), `${num(x.f)} / ${num(x.n)}`]),
						),
					)
				: "") +
			(D.releases?.length ? releasesPanel(D.releases) : ""),
	);
}

const ALERT_SOURCES = {
	host: "Host",
	ci: "CI",
	queue: "Queue drop",
	red_suite: "Red suite",
	landing_check: "Landing check",
};
let alertDays = 7;
function alertsTab() {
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

function cachesTab() {
	return stack(
		`<div class="pair">${join(["tasks", "mbx"], (k) => {
			const xs = (D.cacheTrend ?? []).filter((x) => x.k === k),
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
				)}</div><div class="axis"><span>${fmt(ds[0])}</span><span>${fmt(ds.at(-1))}</span></div></div>`,
				`<small>Last bucket · ${sampleAge(xs.at(-1)?.x)}</small>`,
			);
		})}</div>` +
			panel(
				"Remote task cache · 7d",
				D.ratios?.length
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
			),
	);
}

function liveHostCards() {
	const withHw = hosts.filter((h) => hardware(h) != null);
	if (!withHw.length) return "";
	return join(withHw, (h) => {
		const i = hosts.indexOf(h);
		const history = (D.work ?? []).filter((x) => x.h === h.h);
		const last = hardware(h);
		return `<div class="surface host"><div class="split flow"><h3 class="title">${icon("host", 16)}${e(h.h)}</h3>${pill(freshHardware(h) ? "Live" : "Hourly", freshHardware(h) ? "blue" : "gold")}</div>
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
			<div class="split"><div class="tinyplot">${chart(h.series?.map((p) => p?.c) ?? history.map((a) => a.c), "blue")}</div>${button(`host:${i}`, `History ${icon("right", 13)}`, "small blue")}</div></div>`;
	});
}

function fleetTab() {
	const expectedSet = new Set(D.expected ?? []);
	const visible = hosts.filter((h) => showAllHosts || expectedSet.has(h.h) || fresh(h.x, D.stale));
	const quotaByHost = new Map();
	for (const { h, r, p, x } of D.quota ?? []) {
		const row = quotaByHost.get(h) ?? { x };
		row[r] = p;
		if (x < row.x) row.x = x;
		quotaByHost.set(h, row);
	}
	const cards = liveHostCards();
	return stack(
		(cards ? `<div id="cards" class="cards">${cards}</div>` : "") +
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

function sourcesTab() {
	return stack(
		panel(
			"Telemetry stream freshness · 7d",
			table(
				["Stream", "Status", "Records", "Observed", "Arrived"],
				(D.events ?? [])
					.map((x) => [
						e(x.s),
						`<div class="line flow">${streamStatus(x)}${x.why ? `<small>${e(x.why)}</small>` : ""}</div>`,
						num(x.n) + (x.z == null ? "" : ` · ${num(x.c)}/${num(x.z)} staged`),
						x.o ? age(x.o) : "—",
						x.t ? age(x.t) : pill("No rows", "gold"),
					])
					.concat(
						(D.counts ?? []).map((x) => [e(x.k), "", `${num(x.n)} *`, "—", x.x ? age(x.x) : pill("No rows", "gold")]),
					),
			) + note("Gaps appear first. Observed is when the source produced the record; Arrived is ingest time."),
		),
	);
}

function details(h) {
	const last = h.latest;
	if (!last) return note(hostLabel(h));
	return (
		note(`${hostLabel(h)} · ${e(last.frame.incarnation)} · sample ${num(last.frame.sample)}`) +
		join(
			[
				["c", "CPU", "blue"],
				["m", "RAM", "violet"],
				["d", "Least free · GiB", "green"],
			],
			([k, t, color]) => {
				const series = k === "c" ? h.series : gaps(h.points, k);
				const format = k === "d" ? num : pct;
				return panel(
					t,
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
		)
	);
}
function hostSheet(i) {
	const h = hosts[i];
	const a = (D.work ?? []).filter((x) => x.h === h.h),
		last = a.at(-1);
	openSheet(
		`<b>${e(h.h)}</b>`,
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
					)),
	);
}

const navPages = {
	attention: ["Overview", "watch"],
	projects: ["Backlog", "inbox"],
	models: ["Spend & Quality", "models"],
	system: ["System", "perf"],
};
const route = () => parseRoute(location.hash);
function subnav(view) {
	return `<div class="tabs">${join(Object.entries(sections[view.page]), ([tab, label]) => navLink(routeHash({ ...view, tab }), label, "", tab === view.tab))}</div>`;
}
function reads({ page, repo, tab }) {
	if (page === "attention") return ["attention"];
	if (page === "projects") return repo ? ["projects", `project?repo=${encodeURIComponent(repo)}`] : ["projects"];
	return [`${page}/${tab}`];
}
function viewBody(view) {
	const { page, repo, tab } = view;
	if (page === "attention") return attention();
	if (page === "projects") return repo ? project(view) : directory();
	const body =
		page === "system"
			? tab === "ci"
				? ciTab()
				: tab === "alerts"
					? alertsTab()
					: tab === "caches"
						? cachesTab()
						: tab === "fleet"
							? fleetTab()
							: sourcesTab()
			: tab === "spend"
				? spendTab()
				: tab === "quality"
					? qualityTab()
					: modelHealthTab();
	return stack(`<div class="split flow">${subnav(view)}</div>${body}`);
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
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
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
	D = {
		...base.data,
		...detail?.data,
		...(detail ? { allRepos: base.data.repoSummary } : {}),
		live: names,
		interval: base.interval,
	};
	for (const name of names) {
		const entry = fleet.get(name) ?? { history: [], live: [], status: "Connecting" };
		if (recorded !== undefined) entry.historyFailed = !recorded;
		if (recorded) entry.history = recorded.filter((r) => r.host === name);
		fleet.set(name, entry);
	}
	asOf = Math.min(base.at, detail?.at ?? Infinity);
	now = Date.now();
	today = stamp(now);
	dates = Array.from({ length: 30 }, (_, i) => stamp(now - (30 - i) * day));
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
			Promise.all(keys.map((key) => fetchData(`/dashboard/${key}`, controller.signal))),
			loadHosts ? fetchData("/dashboard/hosts", controller.signal).catch(() => null) : undefined,
		]);
		if (controller.signal.aborted || location.hash !== hash || $("drawer").classList.contains("open")) return;
		display(results, recorded);
		keys.forEach((key, i) => {
			cache.set(key, results[i]);
		});
	} catch (error) {
		if (controller.signal.aborted || location.hash !== hash) return;
		if (error instanceof UnknownProject) {
			for (const key of keys) cache.delete(key);
			D = asOf = null;
			render(notice(`${e(view.repo)} is no longer available. ${navLink("#projects", "Browse backlog")}`));
			return;
		}
		console.error("Dashboard update failed", error);
		if ($("loadingView")) $("loadingView").textContent = "Data unavailable.";
		$("status").innerHTML = notice(
			"Update failed. " +
				(asOf ? `Last successful read ${new Date(asOf).toLocaleString()}. ` : "") +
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
	scope = "";
	filter = "active";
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
		caret = active?.selectionStart;
	const links = join(Object.entries(navPages), ([key, [label, glyph]]) =>
		navLink(`#${key}`, icon(glyph) + label, "", key === page),
	);
	const clock = asOf ? new Date(asOf).toISOString().slice(11, 16) : "--:--";
	const body =
		unavailable ??
		(D ? viewBody(view) : stack(`${view.tab ? subnav(view) : ""}<p class="muted" id="loadingView">Loading…</p>`));
	$("app").innerHTML =
		`<header class="topline"><div class="top">${navLink("#attention", `${mark}Quest`, "logo")}<nav>${links}</nav>${button("refresh", `${icon("clock", 14)} ${clock} UTC`, "clock muted small", "Refresh now · refreshes every minute")}</div></header>
	<main class="shell"><div class="mast">${art}<h1>${navPages[page][0]}</h1></div>${body}
	<footer><span>${asOf ? `Updated ${new Date(asOf).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}</span>${navLink("#system/sources", `Telemetry ${icon("right", 13)}`)}</footer></main>`;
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
function dispatch(command) {
	if (command === "refresh") return refresh();
	const [key, a] = command.split(":");
	$("tooltip").hidden = true;
	if (key === "close") return closeSheet();
	if (key === "host") return hostSheet(+a);
	if (key === "range") range = +a;
	else if (key === "alertDays") alertDays = +a;
	else if (key === "price") price = a;
	else if (key === "filter") filter = a;
	else if (key === "hosts") showAllHosts = a === "all";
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
	if (ev.target.id === "repoSearch") {
		scope = ev.target.value;
		$("matrix").innerHTML = repositoryTable();
	}
});
document.addEventListener("change", (ev) => {
	if (ev.target.id === "repoSelect") location.hash = projectHash(ev.target.value);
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
	tip.style.left = `${Math.max(4, Math.min(ev.clientX + 13, innerWidth - tip.offsetWidth - 10))}px`;
	tip.style.top = `${ev.clientY + tip.offsetHeight + 18 > innerHeight ? ev.clientY - tip.offsetHeight - 10 : ev.clientY + 14}px`;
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
