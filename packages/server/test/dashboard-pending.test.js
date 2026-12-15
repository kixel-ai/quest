import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { pages } from "../dashboards/pages";
import * as display from "../dashboards/ui/display.js";
import * as pipeline from "../dashboards/ui/pipeline.js";

async function render(hash, fixtures = {}) {
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const noop = () => {};
	const events = { addEventListener: noop };
	const elements = {
		app: { setAttribute: noop, removeAttribute: noop },
		status: { replaceChildren: noop },
		drawer: { classList: { contains: () => false } },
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

test("Fleet keeps hourly peaks separate while live telemetry is pending", async () => {
	const { html } = await render("#system/fleet", {
		overview: { work: [{ h: "build", m: 97.3, x: new Date(Date.now() - 2 * display.day).toISOString() }] },
	});
	expect(html).toContain("build");
	expect(html).toContain("Connecting");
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

test("legacy model summary and spend trend render from their original reads", async () => {
	for (const hash of ["#models/summary", "#models/trend"]) {
		const { html, reads } = await render(hash, {
			models: { models: [{ r: "writer", m: "model" }] },
			overview: { budget: [{ x: display.stamp(Date.now() - display.day), n: 7 }] },
		});
		expect(reads).toEqual(["/dashboard/overview", "/dashboard/models"]);
		expect(html).toContain("Sessions");
	}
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
