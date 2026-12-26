// The repository directory.

import { activeRepo, backlogStrip, repoBacklogTable } from "./backlog.js";
import { panel, tabs } from "./display.js";
import { navLink, netNew, priceSwitch, releasesPanel, search, stack } from "./shared.js";
import { D, filter, scope } from "./state.js";

function buildShare() {
	const [selected, other] = netNew(D.efficiency?.[0]);
	return `<div class="surface kpis"><div class="kpi"><small>Net-new product build · 7d · ${selected.label}</small><b class="green">${selected.text}</b><small>${other.label} ${other.text} · ${navLink("#models/spend", "Breakdown")}${`${selected.text}${other.text}`.includes("*") ? " · * some spend is unpriced" : ""}</small></div></div>`;
}
export function directory() {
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
			buildShare() +
			panel("Repositories", `<div id="matrix">${repositoryTable()}</div>`, tools) +
			(D.releases?.length ? releasesPanel(D.releases) : ""),
	);
}
export function repositoryTable() {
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
