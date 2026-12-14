// bun packages/server/test/reader.ts — alternate the old and new plans over the same 90 days of data.
import { DATABASE, READONLY_USER, migrate, migrations, statements } from "../src/migrate";
import { exec } from "../src/shared/clickhouse";
import { startClickHouse } from "./clickhouse";
import { populate } from "./fixture";

const server = await startClickHouse();
try {
	const db = { ...server.admin, database: DATABASE };
	const reader = { ...db, user: READONLY_USER, password: "reader" };
	const list = migrations();
	await migrate(server.admin, "reader", list.slice(0, 49));
	await populate(db);
	for (const user of [db, reader])
		console.log(
			await exec(
				user,
				"SELECT currentUser(), getSetting('max_threads'), getSetting('max_execution_time'), version()",
			),
		);

	const views = [
		"v_reported_breakages",
		"v_breakages",
		"v_pr_cost",
		"v_escaped_bugs",
		"v_model_cells",
		"ui_tiebreaker_escapes",
		"ui_rules_deltas",
		"ui_writer_pulls",
		"ui_reviewer_pulls",
	];
	const before = new Map<string, string>();
	const originals = list
		.slice(0, 49)
		.flatMap((m) => statements(m.sql))
		.reverse();
	const changes = statements(list[49]!.sql);
	const restore = changes.map((sql) => {
		const name = sql.match(/CREATE OR REPLACE VIEW (\w+) AS/)![1]!;
		return originals.find((s) => s.includes("CREATE OR REPLACE VIEW " + name + " AS"))!;
	});
	for (let trial = 0; trial < 5; trial++) {
		for (const [label, definitions] of [
			["before", restore],
			["after", changes],
		] as const) {
			for (const sql of definitions) await exec(db, sql);
			for (const view of views) {
				const sql = "SELECT * FROM " + view + " ORDER BY ALL";
				const start = performance.now();
				const result = await exec(reader, sql);
				const ms = Math.round(performance.now() - start);
				if (!before.has(view)) before.set(view, result);
				if (before.get(view) !== result) throw new Error(view + " output changed");
				console.log(label, view, ms, result.length);
			}
		}
	}
} finally {
	await server.stop();
}
