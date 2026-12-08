import { afterAll, beforeAll, expect, test } from "bun:test";

import { type Connection, send } from "../src/shared/clickhouse";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { filters, panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { populate } from "./fixture";

let clickhouse: TestServer;
let admin: Connection;
let reader: Connection;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	admin = { ...clickhouse.admin, database: DATABASE };
	await clickhouse.phase("migrate", () => migrate(clickhouse.admin, "reader"));
	await populate(admin);
	reader = { ...admin, user: READONLY_USER, password: "reader" };
});
afterAll(async () => {
	await clickhouse?.stop();
});

// Every panel's query runs as the read-only user against a populated store, as the dashboard reads it. Wall-clock
// latency varies with host load, so `pages.ts` measures it instead of the gate.
test("every panel reads the populated store", async () => {
	for (const [id, panel] of Object.entries(panels)) {
		const response = await send(reader, panel.sql(filters(new URLSearchParams({ days: "30" }))), {
			default_format: "JSON",
		});
		expect(response.status, id).toBe(200);
		const { data } = (await response.json()) as { data: unknown[] };
		expect(data.length, id).toBeGreaterThan(0);
	}
});
