import { expect, test } from "bun:test";
import { createContext, SourceTextModule } from "node:vm";
import { pages } from "../dashboards/pages";
import * as display from "../dashboards/ui/display.js";

const UI = new URL("../dashboards/ui/", import.meta.url);

/** Run the dashboard's modules afresh over `globals`, as a page load does. */
async function load(globals) {
	const context = createContext(globals);
	const modules = new Map();
	const read = (href) => {
		if (!modules.has(href))
			modules.set(
				href,
				Bun.file(new URL(href))
					.text()
					.then((source) => new SourceTextModule(source, { context, identifier: href })),
			);
		return modules.get(href);
	};
	const entry = await read(new URL("dashboard.js", UI).href);
	await entry.link((specifier, from) => read(new URL(specifier, from.identifier).href));
	await entry.evaluate();
}

/** Load the dashboard at `hash`, each read answering its page's fixtures over empty data, then click `command`, if any. */
async function render(hash, fixtures = {}, command = undefined) {
	const noop = () => {};
	const listeners = {};
	const events = { addEventListener: noop };
	const elements = {
		app: { setAttribute: noop },
		status: { replaceChildren: noop },
		drawer: { classList: { contains: () => false }, querySelector: () => ({ focus: noop }) },
		tooltip: {},
	};
	const reads = [];
	const idle = Promise.withResolvers();
	elements.app.removeAttribute = (name) => name === "aria-busy" && idle.resolve();
	await load({
		AbortController,
		AbortSignal,
		URLSearchParams,
		console,
		location: { hash },
		window: { ...events, scrollTo: noop },
		document: {
			addEventListener: (type, listener) => (listeners[type] = listener),
			body: { style: {} },
			getElementById: (id) => elements[id],
		},
		setTimeout: noop,
		clearTimeout: noop,
		setInterval: noop,
		clearInterval: noop,
		fetch: async (path) => {
			reads.push(path);
			const page = path.slice("/dashboard/".length).split("?")[0];
			const data = Object.fromEntries(Object.keys(pages[page]).map((key) => [key, []]));
			return Response.json({
				at: Date.now(),
				data: { ...data, ...fixtures[page] },
			});
		},
	});
	await idle.promise;
	if (command) listeners.click({ target: { closest: () => ({ dataset: { do: command } }) } });
	expect(elements.status.innerHTML).toBeUndefined();
	expect(elements.app.innerHTML.includes("Loading…")).toBe(false);
	return { html: elements.app.innerHTML, drawer: elements.drawer.innerHTML, reads };
}

test("Fleet lists expected hosts and opens their heartbeat and activity summary", async () => {
	const { html, drawer } = await render(
		"#system/fleet",
		{
			"system/fleet": {
				expected: ["build", "offline"],
				beats: [{ h: "build", x: new Date().toISOString(), n: 3, r: 2 }],
			},
		},
		"host:0",
	);
	expect(html).toContain("offline");
	expect(html).toContain("build");
	expect(drawer).toContain("Heartbeat");
	expect(drawer).toContain("3 sessions · 2 reviews in 24h");
});

test("every tab renders on empty data from its own reads", async () => {
	const tabs = Object.entries(display.sections).flatMap(([page, sections]) =>
		Object.keys(sections).map((tab) => `${page}/${tab}`),
	);
	expect(tabs).toContain("models/health");
	for (const key of ["attention", "projects", ...tabs])
		expect((await render(`#${key}`)).reads, key).toEqual([`/dashboard/${key}`]);
	expect((await render("#projects/org/repo")).reads).toEqual([
		"/dashboard/projects",
		"/dashboard/project?repo=org%2Frepo",
	]);
});

test("the product efficiency panel names tooling meta-work only when it is configured", async () => {
	const efficiency = (has_meta) =>
		Array.from({ length: 30 }, (_, i) => ({
			...{ x: new Date(Date.now() - (30 - i) * 86_400_000).toISOString().slice(0, 10), has_meta },
			...{ build: 40, overhead: 30, fix: 20, meta: has_meta ? 10 : 0, total: has_meta ? 100 : 90 },
			...{ sub_build: 3, sub_overhead: 1, sub_fix: 1, sub_meta: 0, sub_total: 5 },
			...{ net_new_pct: 40, sub_net_new_pct: 60, spend_complete: true, sub_spend_complete: false },
		}));
	for (const configured of [true, false]) {
		const { html } = await render("#models/spend", { "models/spend": { efficiency: efficiency(configured) } });
		expect(html).toContain("Net-new product build %");
		expect(html).toContain("60% *");
		expect(html).toContain("API list 40%");
		expect(html).toContain("shares are estimates");
		expect(html.includes("Tooling meta-work")).toBe(configured);
		expect(html).not.toMatch(/NaN|undefined|Infinity/);
	}
	// Only the subscription estimate lacks a price here, so shares of API list prices are exact.
	const listed = await render("#models/spend", { "models/spend": { efficiency: efficiency(false) } }, "price:a");
	expect(listed.html).toContain('<span class="focusnum green">40%</span>');
	expect(listed.html).not.toContain("shares are estimates");
	const unpriced = efficiency(false).map((row) => ({ ...row, spend_complete: false }));
	const partial = await render("#models/spend", { "models/spend": { efficiency: unpriced } }, "price:a");
	expect(partial.html).toContain("shares are estimates");
	const { html } = await render("#projects", { projects: { efficiency: efficiency(false).slice(-1) } });
	expect(html).toContain("60% *");
	expect(html).toContain("API list 40%");
});

test("titles from GitHub and alerts are escaped", async () => {
	const title = '<img src=x onerror="alert(1)">';
	const at = new Date().toISOString();
	const escalations = {
		ok: true,
		active: 1,
		escalations: [
			{
				repository: "org/app",
				source: "host",
				key: "host:runner:disk",
				title,
				host: "runner",
				threadId: null,
				pr: 9,
				reason: "<b>Nightly</b>",
				escalatedAt: at,
			},
		],
	};
	const redStreaks = [
		{
			repository: "org/broken",
			workflow: "<b>Nightly</b>",
			event: "push",
			failures: 2,
			redSince: at,
			url: "https://github.com/org/broken/actions/runs/2",
			redQuests: [{ path: "quest/m0/red/suite.md", title, url: "https://github.com/org/broken/q" }],
		},
	];
	const check = async (page, fixture, ...escaped) => {
		const { html } = await render(`#${page}`, { [page]: fixture });
		expect(html, page).not.toContain("<img src=x");
		expect(html, page).not.toContain("<b>Nightly");
		for (const text of escaped) expect(html, page).toContain(text);
	};
	const image = "&lt;img src=x";
	const bold = "&lt;b&gt;Nightly&lt;/b&gt;";
	await check("attention", { redStreaks, anomalies: { alertEscalations: escalations } }, image, bold);
	await check("system/ci", { redStreaks }, image, bold);
	await check("system/alerts", { escalations }, image, bold);
});

test("a failed check reads as unavailable, never as healthy", async () => {
	for (const [page, fixture, text] of [
		["attention", { redStreaks: null }, "check unavailable"],
		["system/ci", { redStreaks: null }, "check unavailable"],
		["models/health", { durations: null }, "Session durations unavailable"],
		["system/alerts", { escalations: null }, "Escalations unavailable"],
	])
		expect((await render(`#${page}`, { [page]: fixture })).html, page).toContain(text);
});

test("dashboard hashes round trip and default to a safe view", () => {
	for (const hash of [
		"#attention",
		"#projects",
		"#projects/org/dotted.name",
		"#models/spend",
		"#models/quality",
		"#models/health",
		"#system/ci",
		"#system/alerts",
		"#system/caches",
		"#system/fleet",
		"#system/sources",
	]) {
		expect(display.routeHash(display.parseRoute(hash))).toBe(hash);
	}
	expect(display.parseRoute("")).toEqual({ page: "attention" });
	expect(display.parseRoute("#projects/org/repo")).toEqual({
		page: "projects",
		repo: "org/repo",
	});
	expect(display.parseRoute("#projects/org/repo/ci")).toEqual({
		page: "projects",
		repo: "org/repo",
	});
	for (const hash of ["#projects/bad", "#projects/org/%2F", "#projects/org/repo/ci/extra"]) {
		expect(display.parseRoute(hash)).toEqual({ page: "projects" });
	}
	expect(display.parseRoute("#models/experiments")).toEqual({
		page: "models",
		tab: "health",
	});
	expect(display.parseRoute("#models/nope")).toEqual({
		page: "models",
		tab: "spend",
	});
	expect(display.parseRoute("#system")).toEqual({ page: "system", tab: "ci" });
	expect(display.parseRoute("#__proto__")).toEqual({ page: "attention" });
});

test("open PR titles are cut before escaping, and only HTTPS or same-site URLs become links", async () => {
	const t = `${"x".repeat(55)}<b>`;
	const activePulls = [{ r: "org/repo", n: 1, t, z: "S", active: true, a: 1 }];
	const { html } = await render("#models/spend", { "models/spend": { activePulls } });
	expect(html).toContain(`#1 ${"x".repeat(55)}&lt; <svg`);
	for (const href of ["https://github.com/org/repo", "/"])
		expect(display.link(href, "title")).toStartWith(`<a href="${href}"`);
	for (const href of [
		"javascript:alert(1)",
		"http://example.com",
		"//example.com",
		"/\\example.com",
		" https://x",
		null,
	])
		expect(display.link(href, "title")).toBe("title");
});
