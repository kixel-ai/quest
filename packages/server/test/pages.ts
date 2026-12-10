// Measure each Grafana dashboard's queries against the populated fixture: `bun packages/server/test/pages.ts [scale] [runs]`.
//
// A dashboard is loaded once every panel's query has answered, all at once as Grafana sends them, as Grafana's user
// with every variable at its default. Reports each load's wall time with ClickHouse's query cache dropped first (cold)
// and right after (cached), and each panel's median cold time.

import { dashboards } from "../dashboards/dashboards";
import { exec, rows } from "../src/shared/clickhouse";
import { DATABASE, GRAFANA_USER, migrate, setPassword } from "../src/migrate";
import { startClickHouse } from "./clickhouse";
import { populate } from "./fixture";
import { ALL, type Value, interpolate } from "./grafana";

const scale = Number(process.argv[2] ?? "1");
const runs = Number(process.argv[3] ?? "15");
const clickhouse = await startClickHouse();
try {
	const db = { ...clickhouse.admin, database: DATABASE };
	await migrate(clickhouse.admin, "reader");
	await setPassword(db, GRAFANA_USER, "grafana");
	const started = performance.now();
	await populate(db, scale);
	console.log(`populated in ${Math.round(performance.now() - started)} ms`);
	const grafana = { ...db, user: GRAFANA_USER, password: "grafana" };
	const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
	for (const dashboard of dashboards) {
		const variables: Record<string, Value> = {};
		for (const variable of dashboard.templating.list)
			variables[variable.name] =
				variable.type === "custom"
					? variable.current.value
					: variable.includeAll
						? ALL
						: String(Object.values((await rows(grafana, interpolate(variable.query, variables)))[0]!)[0]);
		const queries = dashboard.panels.flatMap((panel) =>
			panel.targets ? [{ title: panel.title, sql: interpolate(panel.targets[0]!.rawSql, variables) }] : [],
		);
		const panelMs = new Map<string, number[]>();
		const load = async (record: boolean) => {
			const start = performance.now();
			await Promise.all(
				queries.map(async ({ title, sql }) => {
					const begun = performance.now();
					await rows(grafana, sql, { max_execution_time: "10" });
					if (record) panelMs.set(title, [...(panelMs.get(title) ?? []), performance.now() - begun]);
				}),
			);
			return performance.now() - start;
		};
		const cold: number[] = [];
		const warm: number[] = [];
		// One unmeasured load warms connections and ClickHouse's other caches.
		for (let run = -1; run < runs; run++) {
			await exec(db, "SYSTEM DROP QUERY CACHE");
			const first = await load(run >= 0);
			const second = await load(false);
			if (run >= 0) (cold.push(first), warm.push(second));
		}
		console.log(
			`${dashboard.uid.padEnd(17)} cold median ${median(cold).toFixed(1)} ms, slowest ${Math.max(...cold).toFixed(1)} ms; ` +
				`cached median ${median(warm).toFixed(1)} ms; ` +
				queries.map(({ title }) => `${title} ${median(panelMs.get(title)!).toFixed(1)}`).join(", "),
		);
	}
} finally {
	await clickhouse.stop();
}
