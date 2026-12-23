import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { pages } from "../dashboards/pages";
import * as display from "../dashboards/ui/display.js";

test("Fleet keeps live hardware card values after disconnect", async () => {
	const { measurements } = await import("../dashboards/ui/live");
	const clock = { now: () => Date.UTC(2026, 11, 15), parse: Date.parse };
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const events = { addEventListener() {} };
	const cards = runInNewContext(
		source.slice(source.indexOf("const art ="), source.lastIndexOf("navigate();")) +
			`
			now = Date.now();
			D = { work: [], interval: 5000 };
			hosts = [{ h: "build", x: "2026-12-15T00:00:00Z" }];
			live = { measurements };
			const at = now - 30 * 60000;
			const frame = { sources: [["memory", "host", "ok", at, "", null, { totalBytes: 400, availableBytes: 100 }]] };
			fleet.set("build", { status: "Disconnected", history: [], live: [frame] });
			updateFleet();
			liveHostCards();`,
		{ ...display, window: events, document: events, measurements, Date: clock },
	);
	expect(cards).toContain("75%");
	expect(cards).toContain("build");
});

async function render(hash, fixtures = {}) {
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const noop = () => {};
	const events = { addEventListener: noop };
	const elements = {
		app: { setAttribute: noop, removeAttribute: noop },
		status: { replaceChildren: noop },
		drawer: { classList: { contains: () => false }, querySelector: () => ({ focus: noop }) },
		tooltip: {},
	};
	const reads = [];
	const listeners = {};
	await runInNewContext(
		source.slice(source.indexOf("const art =")),
		{
			...display,
			AbortController,
			AbortSignal,
			URLSearchParams,
			location: { hash },
			window: { ...events, scrollTo: noop },
			document: { addEventListener: (key, listener) => (listeners[key] = listener), body: { style: {} } },
			$: (id) => elements[id],
			setTimeout: noop,
			clearTimeout: noop,
			setInterval: noop,
			clearInterval: noop,
			fetch: async (path) => {
				if (path === "/dashboard/hosts") return Response.json([]);
				reads.push(path);
				const page = path.slice("/dashboard/".length).split("?")[0];
				const data = Object.fromEntries(Object.keys(pages[page]).map((key) => [key, []]));
				return Response.json({
					at: Date.now(),
					hosts: ["build"],
					interval: 5000,
					data: { ...data, ...fixtures[page] },
				});
			},
		},
		{ importModuleDynamically: () => new Promise(() => {}) },
	);
	expect(elements.status.innerHTML).toBeUndefined();
	expect(elements.app.innerHTML.includes("Loading…")).toBe(false);
	return {
		html: elements.app.innerHTML,
		reads,
		click(command) {
			listeners.click({ target: { closest: () => ({ dataset: { do: command } }) } });
			return elements.app.innerHTML;
		},
	};
}

test("Overview shows nominal status, backlog KPIs, and actionable repo counts without dumping quests", async () => {
	const { html, reads } = await render("", {
		attention: {
			repoSummary: [
				{
					r: "org/active",
					archived: false,
					imports: 7,
					maintainer_waiting: 2,
					ready: 3,
					draft: 1,
					merging: 1,
					merged: 10,
					escaped: 1,
					spent: 50,
					sub_spent: 5,
					prior_merged: 10,
					prior_escaped: 1,
					prior_spent: 50,
					prior_sub_spent: 5,
				},
				{
					r: "org/quiet",
					archived: false,
					imports: 0,
					maintainer_waiting: 0,
					ready: 0,
					draft: 0,
					merging: 0,
					merged: 0,
					escaped: 0,
					spent: 0,
					sub_spent: 0,
					prior_merged: 0,
					prior_escaped: 0,
					prior_spent: 0,
					prior_sub_spent: 0,
				},
			],
		},
	});
	expect(reads).toEqual(["/dashboard/attention"]);
	expect(html).toContain("All systems nominal");
	expect(html).toContain("/quest-import");
	expect(html).toContain("/quest-yolo");
	expect(html).toContain("active");
	expect(html).not.toContain("quiet");
});

test("Overview surfaces shared /api/health anomalies (spend, runaway, escape, cache) and degraded models", async () => {
	const { html } = await render("#attention", {
		attention: {
			anomalies: {
				spend: {
					ok: true,
					status: "elevated",
					spikeRatio: 2,
					recent24hUsd: 500,
					baselineDailyUsd: 100,
					ratio: 5,
					topRepos: [{ repository: "org/hot", spendUsd: 350 }],
					topPulls: [],
				},
				escapeRate: {
					ok: true,
					status: "degraded",
					recent7d: { merged: 40, escaped: 12, rate: 0.3 },
					baseline21d: { merged: 120, escaped: 12, rate: 0.1 },
					topRepos: [{ repository: "org/buggy", merged: 10, escaped: 5, rate: 0.5 }],
				},
				cacheHitRate: {
					ok: false,
					remote: {
						recent: { lookups: 100, hits: 10, rate: 0.1 },
						baseline: { lookups: 500, hits: 300, rate: 0.6 },
						sampled: true,
						ok: false,
					},
					host: {
						recent: { lookups: 100, hits: 60, rate: 0.6 },
						baseline: { lookups: 500, hits: 300, rate: 0.6 },
						sampled: true,
						ok: true,
					},
				},
				runawaySessions: {
					ok: true,
					windowHours: 1,
					thresholds: { costUsd: 35, roles: { planning: { costUsd: 20, sampleCount: 60 } } },
					sessions: [
						{
							harness: "agy",
							session: "s-1",
							repository: "org/hot",
							host: "fedora",
							model: "gemini-4-neon",
							role: "planning",
							costUsd: 42.5,
							thresholdUsd: 35,
							durationMs: 120000,
							cacheReadTokens: 1000,
							endedAt: new Date().toISOString(),
						},
					],
				},
				unpricedModels: { ok: true, models: [{ model: "claude-new", sessions: 12 }] },
				alertEscalations: {
					ok: true,
					active: 2,
					escalations: [
						{ title: "<b>Nightly</b> failure", escalatedAt: new Date(Date.now() - 7_200_000).toISOString() },
					],
				},
			},
			modelThroughput: [{ m: "model-a", degraded: true, rt: 1, bt: 10, rp: 1000, since: null, hosts: [] }],
		},
	});
	expect(html).toContain("Spend spike");
	expect(html).toContain("5.0× baseline");
	expect(html).toContain("Runaway");
	expect(html).toContain("$42.50");
	expect(html).toContain("planning threshold $35.00");
	expect(html).toContain("Escape spike");
	expect(html).toContain("21d baseline");
	expect(html).toContain("Cache drop");
	expect(html).toContain("claude-new");
	expect(html).toContain("2 alerts");
	expect(html).toContain("ago: &lt;b&gt;Nightly&lt;/b&gt; failure");
	expect(html).toContain("12 sessions in 24h without a catalog price");
	expect(html).toContain("Model slow");
	expect(html).toContain("model-a");
});

test("Overview and CI surface red workflow streaks, longest first, beside the repository's red quests", async () => {
	const streak = (workflow, failures, days) => ({
		repository: "org/broken",
		workflow,
		event: "push",
		failures,
		redSince: new Date(Date.now() - days * display.day).toISOString(),
		url: `https://github.com/org/broken/actions/runs/${failures}`,
		redQuests: [{ path: "quest/m0/red/suite.md", title: "Fix <suite>", url: "https://github.com/org/broken/q" }],
	});
	const redStreaks = [streak("Deploy", 59, 26), streak("release-rs", 13, 4)];
	const overview = (await render("#attention", { attention: { redStreaks } })).html;
	expect(overview).toContain("2 workflows");
	expect(overview).toContain("59×");
	expect(overview.indexOf("Deploy")).toBeLessThan(overview.indexOf("release-rs"));
	expect(overview).not.toContain("All systems nominal");
	const ci = (await render("#system/ci", { "system/ci": { redStreaks } })).html;
	expect(ci).toContain('href="https://github.com/org/broken/actions/runs/59"');
	expect(ci).toContain("Fix &lt;suite&gt;");
	expect(ci.indexOf("Deploy")).toBeLessThan(ci.indexOf("release-rs"));
	for (const page of ["attention", "system/ci"])
		expect((await render(`#${page}`, { [page]: { redStreaks: null } })).html).toContain("check unavailable");
});

test("CI tab highlights benchmark regressions red and improvements green", async () => {
	const { html } = await render("#system/ci", {
		"system/ci": {
			queueBacklogs: [{ r: "moq-dev/moq", base: "main", n: 42, reason: "conflict", x: new Date().toISOString() }],
			benchmark: [
				{
					r: "moq-dev/moq",
					t: "throughput_bench",
					m: "mib_per_s",
					u: "MiB/s",
					v: 335,
					b: 153.8,
					x: new Date().toISOString(),
				},
				{
					r: "moq-dev/moq",
					t: "latency_bench",
					m: "p99_ms",
					u: "ms",
					v: 262,
					b: 170.7,
					x: new Date().toISOString(),
				},
			],
		},
	});
	expect(html).toContain("Queue stalls, backlogs & dropped PRs");
	expect(html).toContain("#42");
	expect(html).toContain("conflict");
	expect(html).toContain('<span class="red"><span class="pill">+170.7%</span></span>');
	expect(html).toContain('<span class="green"><span class="pill">+153.8%</span></span>');
	expect(html.indexOf("latency_bench")).toBeLessThan(html.indexOf("throughput_bench"));
});

test("28D range does not compare overlapping windows and Spend warns on incomplete or unmapped pricing", async () => {
	const pulse = Array.from({ length: 30 }, (_, i) => ({
		x: display.stamp(Date.now() - (30 - i) * display.day),
		merged: 10,
		escaped: 1,
		spent: 100,
		sub_spent: 10,
		sessions: 5,
	}));
	const { click } = await render("#attention", { attention: { pulse } });
	const html28 = click("range:28");
	expect(html28).toContain("28d window");
	expect(html28).not.toContain("+100%");

	const { html: spendHtml } = await render("#models/spend", {
		"models/spend": {
			pulse,
			prices: [{ r: "org/repo", x: display.stamp(Date.now() - 2 * display.day), a: 50, c: null, i: 2, un: 50 }],
		},
	});
	expect(spendHtml).toContain("2 sessions had incomplete pricing");
	expect(spendHtml).toContain("$50.00 unmapped API value excluded from Est. spend");
});

test("Overview ignores retired informational hosts in alerts and Fleet hides them by default", async () => {
	const { html, click } = await render("#system/fleet", {
		"system/fleet": {
			expected: ["azure-x64"],
			stale: 120,
			beats: [
				{ h: "azure-x64", s: "active", n: 10, r: 2, x: new Date().toISOString() },
				{ h: "azure-dev", s: "stale", n: 0, r: 0, x: new Date(Date.now() - 5 * display.day).toISOString() },
			],
		},
	});
	expect(html).toContain("azure-x64");
	expect(html).not.toContain("azure-dev");
	expect(click("hosts:all")).toContain("azure-dev");
});

test("each Spend & Quality and System sub-tab renders independently", async () => {
	for (const page of ["models", "system"])
		for (const tab of Object.keys(display.sections[page])) {
			const key = `${page}/${tab}`;
			const { reads, html } = await render(`#${key}`);
			expect(reads).toEqual([`/dashboard/${key}`]);
			expect(html).not.toContain("Loading…");
		}
});

test("Per-repo drill-down shows repo trends and CI regressions without quests or raw PR tables", async () => {
	const { html, reads } = await render("#projects/org/repo", {
		projects: {
			repoSummary: [
				{ r: "org/repo", archived: false, imports: 3, draft: 1, ready: 2, merging: 0, maintainer_waiting: 1 },
			],
		},
		project: {
			repoSummary: [
				{ r: "org/repo", archived: false, imports: 3, draft: 1, ready: 2, merging: 0, maintainer_waiting: 1 },
			],
		},
	});
	expect(reads).toEqual(["/dashboard/projects", "/dashboard/project?repo=org%2Frepo"]);
	expect(html).toContain('id="repoSelect"');
	expect(html).toContain("CI regressions · 7 days");
	expect(html).not.toContain("Search quests");
});

test("Model Health renders model throughput, sparse status, and unavailable states", async () => {
	const { html } = await render("#models/health", {
		"models/health": {
			throughput: [
				{
					m: "model-a",
					status: "insufficient-data",
					degraded: false,
					rn: 2,
					bn: 12,
					rt: 10,
					bt: 20,
					rp: 1000,
					r90: 2000,
					bp: 1100,
					b90: 2200,
					fresh: new Date().toISOString(),
					trend: [[new Date().toISOString(), 10]],
				},
			],
		},
	});
	expect(html).toContain("model-a");
	expect(html).toContain("Low sample");
	expect(html).toContain("<svg");
	const unavailable = await render("#models/health", { "models/health": { throughput: null } });
	expect(unavailable.html).toContain("Model throughput unavailable");
});

test("Spend shows the threshold each runaway session reached", async () => {
	const session = { harness: "claude", repository: "org/hot", host: "h", model: "m", durationMs: 1000 };
	const { html } = await render("#models/spend", {
		"models/spend": {
			runaways: {
				sessions: [
					{ ...session, role: "coordinating", costUsd: 90, thresholdUsd: 81 },
					{ ...session, role: "implementing", costUsd: 52, thresholdUsd: 42 },
				],
			},
		},
	});
	expect(html).toContain("Threshold");
	expect(html).toMatch(/coordinating.*\$81\.00.*\$90\.00.*implementing.*\$42\.00.*\$52\.00/s);
});

test("Alerts shows each window's totals, the chosen window's sources, and escaped escalations", async () => {
	const row = { n: 4, p: 8, dp: 2, dd: 25, po: 3, pm: 2, a: 2, ap: 50, x: 1, xp: 25, f: 0, m: 600_000, m95: null };
	const { html, reads, click } = await render("#system/alerts", {
		"system/alerts": {
			alertHealth: [
				{ ...row, d: 7, s: "", r: "" },
				{ ...row, d: 7, s: "queue", r: "org/app" },
				{ ...row, d: 30, s: "", r: "" },
				{ ...row, d: 30, s: "landing_check", r: "org/lib" },
			],
			escalations: {
				ok: true,
				active: 1,
				escalations: [
					{
						repository: "org/app",
						source: "host",
						key: "host:runner:disk",
						title: '<img src=x onerror="alert(1)">',
						host: "runner",
						threadId: null,
						pr: 9,
						reason: "Out of models",
						escalatedAt: new Date().toISOString(),
					},
				],
			},
		},
	});
	expect(reads).toEqual(["/dashboard/system/alerts"]);
	expect(html).not.toContain("<img src=x");
	expect(html).toContain("&lt;img src=x");
	expect(html).toContain("Host · runner");
	expect(html).toContain("https://github.com/org/app/pull/9");
	expect(html).toContain("25% <small>2/8</small>");
	expect(html).toContain("<td>10m</td><td>—</td>");
	expect(html).toContain("Queue drop");
	expect(html).not.toContain("Landing check");
	expect(click("alertDays:30")).toContain("Landing check");

	const quiet = await render("#system/alerts", {
		"system/alerts": { escalations: { ok: true, active: 0, escalations: [] } },
	});
	expect(quiet.html).toContain("No alert is waiting on a person");
	expect(quiet.html).toContain("No alerts reported");
	const failed = await render("#system/alerts", { "system/alerts": { escalations: null } });
	expect(failed.html).toContain("Escalations unavailable");
});
