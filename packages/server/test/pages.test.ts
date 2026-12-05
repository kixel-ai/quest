import { afterAll, beforeAll, expect, test } from "bun:test";

import { type Connection, rows, send } from "../src/shared/clickhouse";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { filters, panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { populate, refresh } from "./fixture";

let clickhouse: TestServer;
let admin: Connection;
let reader: Connection;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	admin = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await populate(admin);
	await refresh(admin);
	reader = { ...admin, user: READONLY_USER, password: "reader" };
});
afterAll(async () => {
	await clickhouse?.stop();
});

// The page target rests on each panel reading only its prepared aggregates, never the raw store behind them, which a
// row count shows whatever else the host runs: a panel may read each of its sources whole once per mention. Wall-clock
// latency varies with host load, so `pages.ts` measures it instead of the gate.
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
		const limit = panel.sources.reduce((sum, source) => sum + mentions(source) * held.get(source)!, 0);
		expect(statistics.rows_read, id).toBeLessThanOrEqual(limit);
	}
});
