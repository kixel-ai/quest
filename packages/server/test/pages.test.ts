import { afterAll, beforeAll, expect, test } from "bun:test";

import { PR_DETAIL, dashboards } from "../dashboards/dashboards";
import { type Connection, rows } from "../src/shared/clickhouse";
import { DATABASE, GRAFANA_USER, migrate, setPassword } from "../src/migrate";
import { startClickHouse, type TestServer } from "./clickhouse";
import { populate } from "./fixture";
import { ALL, type Value, interpolate } from "./grafana";

let clickhouse: TestServer;
let grafana: Connection;

beforeAll(async () => {
	clickhouse = await startClickHouse();
	const admin = { ...clickhouse.admin, database: DATABASE };
	await clickhouse.phase("migrate", () => migrate(clickhouse.admin, "reader"));
	await setPassword(admin, GRAFANA_USER, "grafana");
	await populate(admin);
	grafana = { ...admin, user: GRAFANA_USER, password: "grafana" };
});
afterAll(async () => {
	await clickhouse?.stop();
});

const reads = new Map<string, Promise<Record<string, unknown>[]>>();

/**
 * Run `sql` as Grafana's user with the data source's timeout, past the query cache so each read runs, once per distinct
 * statement: a panel that ignores a variable interpolates to the same SQL for each of its options, and those repeats
 * were over a third of the test's reads, each costing up to a few hundred ms of ClickHouse CPU.
 */
function read(sql: string) {
	let result = reads.get(sql);
	if (!result) {
		result = rows(grafana, sql, { max_execution_time: "10", use_query_cache: "0" });
		reads.set(sql, result);
	}
	return result;
}

// Every dashboard's variables list their options, and every panel's query runs as Grafana's user against a populated
// store, as Grafana would send it: with All, and with each variable set to an option its own query lists (the populated
// repositories and hosts, and their milestones and PRs) or Unattributed. Every panel but PR Detail's, whose PRs the fixture
// gives no disputes or breakages, shows rows for some setting. Wall-clock latency varies with host load, so `pages.ts`
// measures it instead of the gate. One test per dashboard, so a test's reads stay one dashboard's however many are added.
for (const dashboard of dashboards) {
	test(`${dashboard.uid}: every variable and panel reads the populated store as Grafana's user`, async () => {
		const selected: Record<string, Value> = {};
		const options: Record<string, string[]> = {};
		for (const variable of dashboard.templating.list) {
			if (variable.type === "custom") {
				options[variable.name] = variable.options.map((o) => o.value).filter((v) => v !== ALL);
				selected[variable.name] = variable.current.value;
				continue;
			}
			const listed = (await read(interpolate(variable.query, selected))).map((row) =>
				String(Object.values(row)[0]),
			);
			expect(listed.length, `${dashboard.uid}: ${variable.name}`).toBeGreaterThan(0);
			options[variable.name] = variable.name === "repo" ? [...listed, "Unattributed"] : listed;
			selected[variable.name] = variable.includeAll ? ALL : listed[0]!;
		}
		const settings = [
			selected,
			...Object.entries(options).flatMap(([name, values]) =>
				values.slice(0, 3).map((value) => ({ ...selected, [name]: value })),
			),
		];
		for (const panel of dashboard.panels) {
			if (!panel.targets) continue;
			let filled = false;
			for (const variables of settings) {
				const result = await read(interpolate(panel.targets[0]!.rawSql, variables)).catch((error: unknown) => {
					throw new Error(`${dashboard.uid}: ${panel.title} with ${JSON.stringify(variables)}: ${error}`);
				});
				filled ||= result.length > 0;
			}
			if (dashboard.uid !== PR_DETAIL) expect(filled, `${dashboard.uid}: ${panel.title}`).toBe(true);
		}
	});
}
