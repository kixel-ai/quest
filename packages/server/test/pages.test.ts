import { afterAll, beforeAll, expect, test } from "bun:test";

import { routes } from "../src/main";
import { DATABASE, READONLY_USER, migrate } from "../src/migrate";
import { panels } from "../src/ui/panels";
import { startClickHouse, type TestServer } from "./clickhouse";
import { populate, refresh } from "./fixture";

let clickhouse: TestServer;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	const db = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await populate(db);
	await refresh(db);
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: routes({
			access: async () => true,
			query: { readonly: { ...db, user: READONLY_USER, password: "reader" }, tokens: [] },
			ingest: { db, tokens: [], oidc: null, now: Date.now },
		}),
	});
});
afterAll(async () => {
	await server?.stop(true);
	await clickhouse?.stop();
});

// A page loads its panels in parallel, so each panel's read must fit well inside the 50 ms page target. ClickHouse's
// own query profile excludes HTTP scheduling on a shared test host, and the median of three reads keeps one unrelated
// preemption from deciding the result.
test("every panel reads the populated aggregates within its share of the 50 ms page target", async () => {
	for (const id of Object.keys(panels)) {
		const samples: number[] = [];
		for (let i = 0; i < 3; i++) {
			const response = await fetch(new URL(`/api/ui/${id}?days=30`, server.url));
			expect(response.status, id).toBe(200);
			expect(((await response.json()) as { rows: unknown[] }).rows.length, id).toBeGreaterThan(0);
			samples.push(Number(response.headers.get("Server-Timing")?.split("dur=")[1]));
		}
		expect(samples.sort((a, b) => a - b)[1], id).toBeLessThan(25);
	}
});
