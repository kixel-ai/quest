// The overview.

import { actionable, backlogStrip, overviewTrendGrid, repoBacklogTable } from "./backlog.js";
import { button, count, e, empty, icon, money, num, panel, pct, pill, uniq } from "./display.js";
import { age, navLink, priceSwitch, prLink, rangeSwitch, runLink, stack } from "./shared.js";
import { D, hosts, range } from "./state.js";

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

	// 4. CI regressions (failing ≥50% or sustained perf regression ≥25% of runs with ≥3 hits)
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

	// 5. Cache hit rate drop (from shared /api/health cacheHitRate check: 6h vs prior 7d, remote + host)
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

	// 6. Queue stalls / drops (consolidated with actionable PR names)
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

	// 6. Expected hosts down/stale (ignore retired/informational hosts)
	const expectedSet = new Set(D.expected ?? []);
	for (const [i, h] of hosts.entries()) {
		if (!expectedSet.has(h.h)) continue;
		if (h.s === "missing" || h.s === "stale" || h.s === "no heartbeat")
			alert(
				"red",
				"Host",
				button(`host:${i}`, e(h.h), "blue"),
				h.x ? `Last heartbeat ${age(h.x)} ago` : "Missing heartbeat",
			);
	}

	// 7. Telemetry gaps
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

export function attention() {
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
		alertsPanel() +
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
