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

test("Attention renders remote cache drops and System Caches renders remote task cache ratios", async () => {
	const attention = await render("#attention", {
		attention: {
			cacheTrend: Array.from({ length: 30 }, (_, i) => ({
				x: new Date(Date.now() - (30 - i) * 86_400_000).toISOString().slice(0, 10),
				h: 3,
				m: 7,
			})),
			anomalies: {
				cacheHitRate: {
					ok: false,
					remote: { ok: false, recent: { rate: 0.1 }, baseline: { rate: 0.8 }, sampled: true },
				},
			},
		},
	});
	expect(attention.html).toContain("Cache drop");
	expect(attention.html).toContain("remote 10% vs 80%");
	expect(attention.html).toContain("Task cache hit rate");
	expect(attention.html).toContain("42 hits / 140 lookups");

	const caches = await render("#system/caches", {
		"system/caches": {
			ratios: [
				{ r: "kixel-ai/quest", k: "test", h: 8, n: 10, s: 42 },
				{ r: "kixel-ai/quest", k: "lint", h: 0, n: 5, s: 0 },
			],
		},
	});
	expect(caches.html).toContain("Remote task cache · 7d");
	expect(caches.html).toContain("80%");
	expect(caches.html).toContain("0%");
	expect(caches.html).not.toContain("mbx");
	expect(caches.html).not.toContain("host reports");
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
		"/\t/example.com",
		"/\n\\example.com",
		" https://x",
		null,
	])
		expect(display.link(href, "title")).toBe("title");
});

test("every page and the host drawer preserve hostile text and only emit safe links", async () => {
	// Sweep each metacharacter through the title cut, including payloads whose escaped form exceeds it.
	const escaped = (s) =>
		s
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
			.replaceAll("'", "&#39;");
	const chars = `&<>"'`;
	const schemes = [
		"javascript:alert(1)",
		"data:text/html,x",
		"//bad.invalid",
		"/\\bad.invalid",
		"https://example.org/?q=",
	];
	for (const [i, scheme] of schemes.entries()) {
		const text = `Probe${chars.repeat(10)}${chars.slice(i)}${chars.repeat(3)}<injected data-bad="1">`;
		const url = scheme + text;
		const r = `org/${text}`;
		const at = new Date().toISOString();
		const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
		const releases = (mark) => [
			{
				tag: mark("release"),
				upstream_repository: "org/upstream",
				repository: mark("consumer"),
				input_name: mark("input"),
			},
		];
		const regressions = (mark) => ({
			redStreaks: [
				{
					repository: "org/repo",
					workflow: mark("workflow"),
					event: text,
					failures: 2,
					redSince: at,
					url,
					redQuests: [{ title: text, url }],
				},
			],
			queueBacklogs: [{ r: "org/app", n: 1, base: text, reason: mark("drop") }],
		});
		const runaways = (mark) => ({
			sessions: [{ repository: "org/app", model: mark("runaway"), harness: text, role: text, host: text }],
		});
		const escalations = (mark) => ({
			active: 1,
			escalations: [
				{ repository: "org/repo", source: text, host: text, title: mark("alert"), reason: text, escalatedAt: at },
			],
		});
		const jobs = (mark) => [{ r: "org/repo", w: mark("ci"), j: text }];
		const fixtures = {
			attention: (mark) => ({
				...regressions(mark),
				gaps: [{ s: mark("gap"), st: text }],
				ciFailing: [{ r: mark("failing") }],
				expected: [mark("offline")],
				hosts: [{ h: mark("offline"), s: "missing" }],
				repoSummary: [{ r: mark("backlog"), ready: 1 }],
				anomalies: {
					alertEscalations: escalations(mark),
					runawaySessions: runaways(mark),
					unpricedModels: { models: [{ model: mark("unpriced") }] },
					spend: { status: "elevated", topRepos: [{ repository: mark("spike") }] },
					escapeRate: {
						status: "degraded",
						recent7d: { rate: 1 },
						baseline21d: { rate: 0 },
						topRepos: [{ repository: mark("escapes") }],
					},
				},
			}),
			projects: (mark) => ({ repoSummary: [{ r: mark("directory"), ready: 1 }], releases: releases(mark) }),
			project: (mark) => ({ ci: jobs(mark), queueTimes: [{ x: day, w: 1000, b: 1000 }] }),
			"models/spend": (mark) => {
				const repo = mark("spend");
				return {
					activePulls: [{ r: "org/repo", n: 1, t: text, z: mark("size"), a: 1, active: true }],
					shifts: [{ m: mark("model"), x: day, c: 1 }],
					prices: [{ r: repo, x: day, c: 1, i: 1 }],
					repositories: [{ r: repo }],
					efficiency: [{ x: day, sub_total: 1, sub_build: 1 }],
					runaways: runaways(mark),
					wastedTrend: [{ week: mark("week") }],
					costs: [{ r: mark("merge"), n: 1 }],
				};
			},
			"models/quality": (mark) => ({ escapesByRepo: [{ r: mark("quality") }] }),
			"models/health": (mark) => ({
				models: [{ m: mark("mix"), e: text }],
				durations: [{ m: mark("duration") }],
				designs: [{ cohort: mark("cohort"), surface: text, label: text, arm: text, ended: mark("ended") }],
			}),
			"system/ci": (mark) => ({
				...regressions(mark),
				ci: jobs(mark),
				releases: releases(mark),
				benchmark: [{ r: "org/app", t: mark("benchmark"), m: mark("metric"), u: mark("unit") }],
			}),
			"system/alerts": (mark) => ({
				escalations: escalations(mark),
				alertHealth: [{ d: 7, s: text, r: mark("source") }],
			}),
			"system/caches": (mark) => ({
				ratios: [{ r, k: mark("task"), h: 3, n: 10 }],
			}),
			"system/fleet": (mark) => ({
				expected: [text],
				beats: [{ h: text, x: at }],
				cpu: [{ h: text, r, c: mark("cpu") }],
				waits: [{ h: text, r, c: mark("wait"), y: text }],
			}),
			"system/sources": (mark) => ({
				events: [{ s: mark("stream"), st: text, why: text }],
				counts: [{ k: mark("count") }],
			}),
		};
		expect(Object.keys(fixtures).sort()).toEqual(Object.keys(pages).sort());
		for (const page of Object.keys(fixtures)) {
			const hash = page === "project" ? "#projects/org/repo" : `#${page}`;
			// Every marked field must actually reach its panel, even when another panel uses the same renderer.
			const expected = new Set();
			const mark = (field) => {
				const value = `${field}-${text}`;
				expected.add(value);
				return value;
			};
			const data = { [page]: fixtures[page](mark) };
			if (page === "project") data.projects = { repoSummary: [{ r: mark("option") }] };
			const { html, drawer } = await render(hash, data, page === "system/fleet" ? "host:0" : undefined);
			for (const value of expected) expect(html, `${page} ${value.split("-")[0]}`).toContain(escaped(value));
			if (page === "system/fleet") expect(drawer).toContain(escaped(text));
			const output = html + (drawer ?? "");
			const clipped = escaped(text.slice(0, 56));
			if (page === "models/spend") expect(html).toContain(`#1 ${clipped} <svg`);
			expect(output, page).toContain(escaped(text));
			// Remove complete expected encodings. A raw insertion or a partial entity leaves the marker behind.
			const rest = output
				.replaceAll(escaped(text), "")
				.replaceAll(encodeURIComponent(text), "")
				.replaceAll(clipped, "");
			expect(rest, page).not.toMatch(/<injected|probe[&<>"']/i);
			const unsafe = [];
			await new HTMLRewriter()
				.on("*", {
					element(node) {
						for (const [name, value] of node.attributes) {
							if (name.startsWith("on") || name === "data-bad") unsafe.push(name);
							if (name === "href" || name === "src") {
								const link = new URL(value, "https://dashboard.invalid/");
								if (link.protocol !== "https:" || link.hostname === "bad.invalid") unsafe.push(value);
							}
						}
					},
				})
				.transform(new Response(output))
				.text();
			expect(unsafe, page).toEqual([]);
		}
	}
});
