// The dashboard's shell: routes, reads, rendering, and events. Each tab has a module of its own.

import { attention } from "./attention.js";
import { $, button, e, icon, illustration, join, link, mark, parseRoute, routeHash, sections } from "./display.js";
import { modelHealthTab } from "./models-health.js";
import { qualityTab } from "./models-quality.js";
import { spendTab } from "./models-spend.js";
import { project } from "./project.js";
import { directory, repositoryTable } from "./projects.js";
import { navLink, notice, projectHash, stack } from "./shared.js";
import { closeSheet } from "./sheet.js";
import { clearData, D, resetSearch, setControl, setData, setScope } from "./state.js";
import { alertsTab } from "./system-alerts.js";
import { cachesTab } from "./system-caches.js";
import { ciTab } from "./system-ci.js";
import { fleetTab, hostSheet } from "./system-fleet.js";
import { sourcesTab } from "./system-sources.js";

const art = illustration();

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
function display([base, detail]) {
	asOf = Math.min(base.at, detail?.at ?? Infinity);
	setData({
		...base.data,
		...detail?.data,
		...(detail ? { allRepos: base.data.repoSummary } : {}),
	});
	render();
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
				clearData();
				asOf = null;
				render();
			}
		}
		$("app").setAttribute("aria-busy", "true");
		const results = await Promise.all(keys.map((key) => fetchData(`/dashboard/${key}`, controller.signal)));
		if (controller.signal.aborted || location.hash !== hash || $("drawer").classList.contains("open")) return;
		display(results);
		keys.forEach((key, i) => {
			cache.set(key, results[i]);
		});
	} catch (error) {
		if (controller.signal.aborted || location.hash !== hash) return;
		if (error instanceof UnknownProject) {
			for (const key of keys) cache.delete(key);
			clearData();
			asOf = null;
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
	$("tooltip").hidden = true;
	resetSearch();
	window.scrollTo(0, 0);
	return refresh(true);
}
window.addEventListener("hashchange", navigate);
document.addEventListener("visibilitychange", () => {
	if (document.hidden) clearTimeout(timer);
	else void refresh();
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
function dispatch(command) {
	if (command === "refresh") return refresh();
	const [key, a] = command.split(":");
	$("tooltip").hidden = true;
	if (key === "close") return closeSheet();
	if (key === "host") return hostSheet(+a);
	setControl(key, a);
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
		setScope(ev.target.value);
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
