import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { pages } from "../dashboards/pages";
import * as display from "../dashboards/ui/display.js";
import * as pipeline from "../dashboards/ui/pipeline.js";

test("Overview keeps hourly peaks separate while live telemetry is pending", async () => {
	const source = await Bun.file(new URL("../dashboards/ui/dashboard.js", import.meta.url)).text();
	const data = Object.fromEntries(Object.keys(pages.overview).map((key) => [key, []]));
	data.expected = [];
	data.work = [{ h: "build", m: 97.3, x: new Date(Date.now() - 2 * display.day).toISOString() }];
	const overview = { at: Date.now(), hosts: ["build"], interval: 5000, data };
	const noop = () => {};
	const events = { addEventListener: noop };
	const elements = { app: {}, status: {}, drawer: { classList: { contains: () => false } } };

	// Supply the static imports, hold the optional import open and await the initial render.
	await runInNewContext(
		source.slice(source.indexOf("const art =")).replace("void refresh();", "refresh();"),
		{
			...display,
			...pipeline,
			AbortController,
			AbortSignal,
			window: events,
			document: events,
			$: (id) => elements[id],
			setTimeout: noop,
			clearTimeout: noop,
			setInterval: noop,
			clearInterval: noop,
			fetch: async (path) => Response.json(path === "/dashboard/overview" ? overview : []),
		},
		{ importModuleDynamically: () => new Promise(() => {}) },
	);
	const row = elements.app.innerHTML.match(/<button[^>]*class="hostline"[^>]*>.*?<\/button>/s)?.[0];
	expect(row).toContain("build");
	expect(row).not.toContain("97.3%");
});
