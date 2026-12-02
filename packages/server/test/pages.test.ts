import { afterAll, beforeAll, expect, test } from "bun:test";

import { type Connection, rows, send } from "../src/clickhouse";
import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { aggregates, filters, panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { populate, refresh } from "./fixture";

let clickhouse: TestServer;
let admin: Connection;
let reader: Connection;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	admin = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await populate(admin);
	await refresh(admin);
	reader = { ...admin, user: READONLY_USER, password: "reader" };
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: routes({
			access: async () => true,
			query: { readonly: reader, tokens: [] },
			ingest: { db: admin, tokens: [], oidc: null, now: Date.now },
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

// The page target rests on each panel reading only its prepared aggregates, never the raw store behind them, which a
// row count shows whatever else the host runs: a panel may read each of its sources whole once per mention, and the
// refresh table (one row per aggregate) once per mention.
test("every populated panel reads only its own aggregates", async () => {
	const held = new Map(
		(
			await rows<{ name: string; rows: string }>(
				admin,
				"SELECT name, total_rows AS rows FROM system.tables WHERE database = currentDatabase()",
			)
		).map((table) => [table.name, Number(table.rows)]),
	);
	for (const [id, panel] of Object.entries(panels)) {
		const sql = panel.sql(filters(new URLSearchParams({ days: "30" })));
		// Without the request's LIMIT, whose read-in-order path counts each row it reads twice.
		const response = await send(reader, sql, { default_format: "JSON" });
		expect(response.status, id).toBe(200);
		const { data, statistics } = (await response.json()) as { data: unknown[]; statistics: { rows_read: number } };
		expect(data.length, id).toBeGreaterThan(0);
		const mentions = (name: string) => sql.split(new RegExp(`\\b${name.replace(".", "\\.")}\\b`)).length - 1;
		const limit =
			panel.sources.reduce((sum, source) => sum + mentions(source) * held.get(source)!, 0) +
			mentions("system.view_refreshes") * aggregates.length;
		expect(statistics.rows_read, id).toBeLessThanOrEqual(limit);
	}
});

// The quest's query budget, on the HTTP path a page takes: generous enough for a loaded shared host, where the row
// bound above is the structural check. ClickHouse's own timing excludes HTTP scheduling, and the median of three
// reads keeps one preemption from deciding the result.
test("every populated panel answers well under 100 ms", async () => {
	for (const id of Object.keys(panels)) {
		const samples: number[] = [];
		for (let i = 0; i < 3; i++) {
			const response = await fetch(new URL(`/api/ui/${id}?days=30`, server.url));
			expect(response.status, id).toBe(200);
			await response.arrayBuffer();
			samples.push(Number(response.headers.get("Server-Timing")?.split("dur=")[1]));
		}
		expect(samples.sort((a, b) => a - b)[1], id).toBeLessThan(100);
	}
});
