import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { pages } from "../dashboards/pages";
import * as display from "../dashboards/ui/display.js";
import * as pipeline from "../dashboards/ui/pipeline.js";

test("Fleet keeps the age of stale readings after disconnect", async () => {
	const { measurements } = await import("../dashboards/ui/live");
	const clock = { now: () => Date.UTC(2026, 11, 15), parse: Date.parse };
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const events = { addEventListener() {} };
	const card = runInNewContext(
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
			hostPanel(hosts[0], 0);`,
		{ ...display, ...pipeline, window: events, document: events, measurements, Date: clock },
	);
	expect(card).toContain("75%");
	expect(card).toContain("Disconnected");
	expect(card).toContain("30m");
});

async function render(hash, fixtures = {}) {
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const noop = () => {};
	const events = { addEventListener: noop };
	const summary = Promise.withResolvers();
	const elements = {
		app: { setAttribute: noop, removeAttribute: noop },
		status: { replaceChildren: noop },
		drawer: { classList: { contains: () => false }, querySelector: () => ({ focus: noop }) },
		prTitle: {},
		prSummary: {
			set innerHTML(html) {
				summary.resolve(html);
			},
		},
		prEvents: { querySelector: noop },
		tooltip: {},
	};
	const reads = [];
	const listeners = {};
	// Supply the static imports, hold the optional import open and await the initial render.
	await runInNewContext(
		source.slice(source.indexOf("const art =")),
		{
			...display,
			...pipeline,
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
				if (path.startsWith("/reports/")) return Response.json({ rows: fixtures[path.split("?")[0]] ?? [] });
				const page = path.slice("/dashboard/".length).split("?")[0];
				const data = Object.fromEntries(Object.keys(pages[page]).map((key) => [key, []]));
				return Response.json({
					at: Date.now(),
					hosts: ["build"],
					interval: 5000,
					data: { ...data, reports: [], ...fixtures[page] },
				});
			},
		},
		{ importModuleDynamically: () => new Promise(() => {}) },
	);
	expect(elements.status.innerHTML).toBeUndefined();
	expect(elements.app.innerHTML.includes("Loading…")).toBe(false);
	return {
		html: elements.app.innerHTML,
		summary: summary.promise,
		reads,
		input(id, value, checked = false) {
			listeners.input({ target: { id, value, checked } });
			return elements.app.innerHTML;
		},
		click(command) {
			listeners.click({ target: { closest: () => ({ dataset: { do: command } }) } });
			return elements.app.innerHTML;
		},
	};
}

test("Fleet keeps hourly peaks separate while live telemetry is pending", async () => {
	const { html } = await render("#system/fleet", {
		"system/fleet": {
			stale: 120,
			beats: [
				{ h: "build", s: "active", n: 3, x: new Date().toISOString() },
				// An active reading can expire while the server caches the page.
				{ h: "cached", s: "active", x: new Date(Date.now() - 7201000).toISOString() },
				{ h: "offline", s: "stale", n: 5, x: new Date(Date.now() - display.day).toISOString() },
			],
			work: [
				{
					h: "build",
					m: 97.3,
					x: new Date(Date.now() - 2 * display.day).toISOString(),
				},
			],
		},
	});
	expect(html).toContain("build");
	expect(html).toContain("Connecting");
	expect(html).not.toContain("Active · no HW");
	expect(html).not.toContain("97.3%");
});

test("Attention surfaces a lone quest decision without pulling the overview", async () => {
	const wait = {
		party: "Maintainer",
		kind: "decision",
		text: "Pick a branch",
		choices: JSON.stringify([{ label: "Stable", recommended: true }]),
	};
	const { html, reads } = await render("", {
		attention: {
			needsMe: [
				{
					r: "org/repo",
					q: "quest/a.md",
					url: "https://github.com/org/repo/blob/HEAD/quest/a.md",
					wait_items: [wait],
				},
			],
		},
	});
	expect(reads).toEqual(["/dashboard/attention"]);
	expect(html).toContain("Pick a branch");
	expect(html).toContain("Stable");
	expect(html).toContain("(Recommended)");
	expect(html).not.toContain("Nothing needs you");
});

test("the repo switcher and sub-tabs survive an empty quest tree", async () => {
	const { html, reads } = await render("#projects/org/repo", {
		projects: { repoSummary: [{ r: "org/repo", states: {}, draft: 0, ready: 0, merging: 0 }] },
	});
	expect(reads).toEqual(["/dashboard/projects", "/dashboard/project?repo=org%2Frepo"]);
	expect(html).toContain('id="repoSelect"');
	expect(html).toContain('href="#projects/org/repo/queue"');
});

test("each Models and System sub-tab renders independently", async () => {
	for (const page of ["models", "system"])
		for (const tab of Object.keys(display.sections[page])) {
			const key = page + "/" + tab;
			const { reads, html } = await render("#" + key);
			expect(reads).toEqual(["/dashboard/" + key]);
			expect(html).not.toContain("Spend trend");
		}
});
test("reviewers page by 25 and can hide thin cells", async () => {
	const reviewers = Array.from({ length: 26 }, (_, i) => ({
		model: "seat" + i,
		prs: i === 25 ? 10 : 1,
		thin: i !== 25,
	}));
	const { html, click, input } = await render("#models/reviewers", {
		"models/reviewers": { reviewers },
	});
	expect(html).toContain("Show all 26");
	expect(html).not.toContain("seat25");
	expect(click("all:reviewers")).toContain("seat25");
	expect(input("reviewersThin", "", true)).not.toContain("seat0");
	expect(input("reviewersSearch", "seat25")).toContain("seat25");
	expect(input("reviewersSearch", "none")).toContain("No records in this view.");
});
test("unknown assignments do not count as observed", async () => {
	const { html } = await render("#models/experiments", {
		"models/experiments": {
			experiments: [{ cohort: "pilot", arm: "unknown", prs: 5 }],
		},
	});
	expect(html).toContain("No assigned PRs");
	expect(html).not.toContain("Observed");
});
test("Spend filters closed rows and ranks waste on the shared basis", async () => {
	const wasted = [
		["org/first", 2, 1, 9],
		["org/second", 1, 3, 2],
		["org/none", 0, 0, 0],
		["org/old (id 42)", 1, 0, 0],
	].map(([repository, closed_prs, sub_wasted_usd, wasted_usd]) => ({
		repository,
		closed_prs,
		sub_wasted_usd,
		wasted_usd,
		week: "2026-12-07",
		all_models: true,
	}));
	const { html, click } = await render("#models/spend", {
		"models/spend": {
			wasted,
			repositories: [{ r: "org/old (id 42)" }],
			shifts: [{ m: "api-only", x: display.stamp(Date.now() - display.day), a: 4, c: null }],
		},
	});
	expect(html).not.toContain("Subscription pools");
	expect(html).not.toContain("api-only");
	expect(html).not.toContain("org/none");
	expect(html).toContain("old (id 42)");
	expect(html).not.toContain("#projects/org/old");
	expect(html).toContain("org/second");
	expect(html.indexOf("org/second")).toBeLessThan(html.indexOf("org/first"));
	const api = click("price:a");
	expect(api).toContain("api-only");
	expect(api.indexOf("org/first")).toBeLessThan(api.indexOf("org/second"));
});
test("quota combines resources per host, lowest headroom first", async () => {
	const { html } = await render("#system/plans", {
		"system/plans": {
			quota: [
				{ h: "safe", r: "core", p: 90 },
				{ h: "low", r: "graphql", p: 1 },
				{ h: "low", r: "core", p: 80 },
			],
		},
	});
	expect(html.match(/>low</g)).toHaveLength(1);
	expect(html.indexOf(">low<")).toBeLessThan(html.indexOf(">safe<"));
	expect(html).toContain("Stale");
});

test("Attention uses the selected price for wasted spend and churn, including missing estimates", async () => {
	const { html, click } = await render("#attention", {
		attention: {
			wastedChurn: [
				{ r: "org/one", closed_prs: 1, wasted_usd: 58, sub_wasted_usd: 1 },
				{ r: "org/many", closed_prs: 3, wasted_usd: 20, sub_wasted_usd: null },
			],
		},
	});
	expect(html).toContain("$1.00 in 7d");
	expect(html).toContain("— in 7d");
	const api = click("price:a");
	expect(api).toContain("$58.00 in 7d");
	expect(api).toContain("$20.00 in 7d");
});

test("historical incident names keep GitHub links without offering an unavailable project", async () => {
	const { html } = await render("#attention", {
		attention: {
			ciFailing: [{ r: "org/old", w: "gate", j: "tests", n: 10, f: 1, b: 1 }],
			wastedChurn: [{ r: "org/old", closed_prs: 1, wasted_usd: 100 }],
		},
	});
	expect(html).toContain("https://github.com/org/old/actions");
	expect(html).toContain("https://github.com/org/old/pulls");
	expect(html.includes("#projects/org/old")).toBe(false);
});

test("Reviewer ROI can link an open PR to its quest without loading Projects", async () => {
	const { click, summary } = await render("#models/reviewers", {
		"/reports/prSpend": [{ quest: "quest/active.md" }],
	});
	click("pr:org%2Frepo:7");
	expect(await summary).toContain('href="https://github.com/org/repo/blob/HEAD/quest/active.md"');
});

test("experiment cards show empty arms, surface metrics and differences from the named control", async () => {
	const designs = ["reviewer", "writer"].flatMap((surface) =>
		["pilot", "base"].map((arm) => ({
			surface,
			cohort: surface + "-test",
			control: "base",
			arm,
			label: arm === "base" ? "Baseline" : "Try <this>",
			cell: "arm:" + surface + "-test:" + arm,
			share: 128,
			target_prs: 686,
		})),
	);
	const experiments = designs
		.filter((x) => x.surface !== "writer" || x.arm === "base")
		.map((x) => ({
			...x,
			prs: 2,
			thin: true,
			merged_7d: 2,
			escaped_7d: x.arm === "base" ? 1 : 0,
			escape_7d_pct: x.arm === "base" ? 50 : 0,
			per_pr_usd: x.arm === "base" ? 2 : 3,
			mean_usd: 4,
			writers: ["Actual writer"],
			rounds: 5,
			unique_per_pr: 0.001,
		}));
	const { html } = await render("#models/experiments", {
		"models/experiments": { designs, experiments },
	});
	for (const s of [
		"Try &lt;this&gt;",
		"Baseline",
		"No assigned PRs",
		"5 rounds",
		"0.001 unique",
		"Actual writer",
		"-50 pp",
		"+$1.00",
		"thin",
		"arm%3Areviewer-test%3Apilot",
	])
		expect(html).toContain(s);
});

test("Models & Spend renders model throughput trends and sparse status", async () => {
	const { html } = await render("#models/spend", {
		"models/spend": {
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
					rrp: null,
					rrp90: null,
					brrp: null,
					brrp90: null,
					fresh: new Date().toISOString(),
					trend: [[new Date().toISOString(), 10]],
				},
			],
		},
	});
	expect(html).toContain("trend-label");
	expect(html).toContain("model-a");
	expect(html).toContain("Insufficient data");
	expect(html).toContain("<svg");
});

test("Attention renders degraded and unavailable throughput states", async () => {
	const degraded = await render("#attention", {
		attention: {
			modelThroughput: [{ m: "model-a", degraded: true, rt: 1, bt: 10, rp: 1000, since: null, hosts: [] }],
		},
	});
	expect(degraded.html).toContain("Model throughput");
	expect(degraded.html).toContain("model-a");
	const unavailable = await render("#attention", { attention: { modelThroughput: null } });
	expect(unavailable.html).toContain("Model throughput unavailable");
});

test("Models & Spend renders reviewing durations and unavailable throughput", async () => {
	const { html } = await render("#models/spend", {
		"models/spend": {
			throughput: [
				{
					m: "model-a",
					status: "ok",
					degraded: false,
					rn: 10,
					bn: 10,
					rt: 10,
					bt: 20,
					rp: 1000,
					r90: 2000,
					bp: 1100,
					b90: 2200,
					rrp: 3000,
					rrp90: 4000,
					brrp: 5000,
					brrp90: 6000,
					fresh: new Date().toISOString(),
					trend: [],
				},
			],
		},
	});
	expect(html).toContain("5s");
	const unavailable = await render("#models/spend", { "models/spend": { throughput: null } });
	expect(unavailable.html).toContain("Model throughput unavailable");
});
