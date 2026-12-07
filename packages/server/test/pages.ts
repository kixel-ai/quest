// Measure each dashboard page against the populated fixture: `bun packages/server/test/pages.ts [scale] [runs]`.
//
// A page is populated once its HTML, its assets, and every panel's data have arrived, in the order a browser fetches
// them: the HTML, its deferred assets, then each table and its chart reads. Reports HTTP time through the last byte for
// a cold load, which queries ClickHouse, and a warm one right after, which the dashboard's cache serves, and each
// panel's ClickHouse time on the cold load.

import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { routes } from "../src/main";
import type { PanelResult } from "../src/ui/app";
import { Cache } from "../src/ui/cache";
import { chartFor, pages } from "../src/ui/panels";
import { startClickHouse } from "./clickhouse";
import { populate } from "./fixture";

const scale = Number(process.argv[2] ?? "1");
const runs = Number(process.argv[3] ?? "15");
const clickhouse = await startClickHouse();
try {
	const db = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	const started = performance.now();
	await populate(db, scale);
	console.log(`populated in ${Math.round(performance.now() - started)} ms`);
	const cache = new Cache<PanelResult>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: routes({
			access: async () => true,
			cache,
			query: { readonly: { ...db, user: READONLY_USER, password: "reader" }, tokens: [] },
			ingest: { db, tokens: [], oidc: null, now: Date.now },
		}),
	});
	const get = async (path: string) => {
		const response = await fetch(new URL(path, server.url));
		if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
		return response;
	};
	const bytes = async (path: string) => (await get(path)).arrayBuffer();
	const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
	const clickhouseMs = new Map<string, number[]>();
	const load = async (path: string, panels: readonly Parameters<typeof chartFor>[0][], record: boolean) => {
		const start = performance.now();
		await bytes(path);
		await Promise.all(["/ui/uplot.css", "/ui/dashboard.css", "/ui/uplot.js", "/ui/dashboard.js"].map(bytes));
		await Promise.all(
			panels.map(async (id) => {
				const url = `/api/ui/${id}`;
				const [response, catalog] = await Promise.all([
					get(url),
					chartFor(id, "7")?.group
						? get(url + "?read=catalog").then(async (r) => (await r.json()) as { rows: unknown[][] })
						: null,
				]);
				const timing = Number(response.headers.get("Server-Timing")?.split("dur=")[1]);
				if (record) clickhouseMs.set(id, [...(clickhouseMs.get(id) ?? []), timing]);
				const panel = (await response.json()) as { rows: unknown[][] };
				if (!panel.rows.length || !catalog?.rows.length) return;
				const params = new URLSearchParams({ read: "points", series: JSON.stringify(catalog.rows[0]) });
				for (;;) {
					const page = (await (await get(url + "?" + params)).json()) as { next: string | null };
					if (!page.next) break;
					params.set("cursor", page.next);
				}
			}),
		);
		return performance.now() - start;
	};
	for (const [path, page] of Object.entries(pages)) {
		const cold: number[] = [];
		const warm: number[] = [];
		// One unmeasured load warms connections and ClickHouse's own caches.
		for (let run = -1; run < runs; run++) {
			cache.clear();
			const first = await load(path, page.panels, run >= 0);
			const second = await load(path, page.panels, false);
			if (run >= 0) (cold.push(first), warm.push(second));
		}
		console.log(
			`${path.padEnd(9)} cold median ${median(cold).toFixed(1)} ms, slowest ${Math.max(...cold).toFixed(1)} ms; ` +
				`cached median ${median(warm).toFixed(1)} ms; ` +
				page.panels.map((id) => `${id} ${median(clickhouseMs.get(id)!).toFixed(1)}`).join(", "),
		);
	}
	await server.stop(true);
} finally {
	await clickhouse.stop();
}
