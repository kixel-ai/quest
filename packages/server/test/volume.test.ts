// What the dashboard and health check read stays far inside quest_ro's 1 GB and 10 s on twice the sessions and more
// quest history than production held in December 2026, on a database migrated at that size.

import { afterAll, expect, test } from "bun:test";

import { DATABASE, migrate, migrations, readonlyUser } from "../src/migrate";
import { exec, rows } from "../src/shared/clickhouse";
import { schemaBefore, startClickHouse, stopRefreshes, type TestServer } from "./clickhouse";
import { telemetry } from "./fixture";

const PASSWORD = "reader-secret";

let server: TestServer | undefined;
afterAll(() => server?.stop());

test("a database of production's size migrates, and its heavy views read well inside the reader's limits", async () => {
	server = await startClickHouse();
	const { admin } = server;
	const latest = { ...admin, database: DATABASE };
	await migrate(admin, PASSWORD, migrations());
	await stopRefreshes(latest);
	const db = await schemaBefore(
		latest,
		"quest_volume",
		migrations().filter(({ version }) => version <= 18),
	);
	await telemetry(db, 4, 90);
	// Three more sessions for each, all with records as large as production's average of 2.5 KB.
	await exec(
		db,
		`INSERT INTO sessions SELECT * EXCEPT n REPLACE (concat(session, '-', toString(n)) AS session,
			concat('{"routing":{"passed":[]},"models":[{"model":"m","unpricedCodes":["missing_usage"]}],"turns":"',
				hex(randomString(200)), repeat('{"turn":12,"tokens":345}', 85), '"}') AS raw)
		FROM sessions CROSS JOIN (SELECT number AS n FROM numbers(3)) AS copies`,
	);
	const count = async (sql: string) =>
		Number((await rows<{ n: number }>(db, `SELECT count() AS n FROM ${sql}`, { final: "1" }))[0]!.n);
	expect(await count("sessions")).toBe(288_000);
	expect(await count("quest_snapshots")).toBeGreaterThan(1_500_000);

	await migrate(admin, PASSWORD, migrations(), { database: db.database });
	await stopRefreshes(db);

	// As many threads as a small production host's cores, since each takes memory of its own.
	await exec(db, `ALTER SETTINGS PROFILE ${db.database}_reader ADD SETTINGS max_threads = 4 CONST`);
	/** Memory for reading every column of `view` as quest_ro, whose own limits fail it past 1 GB or 10 s. */
	const memory = async (view: string) => {
		const params = new URLSearchParams({ database: db.database, wait_end_of_query: "1" });
		const response = await fetch(`${admin.url}/?${params}`, {
			method: "POST",
			headers: { "X-ClickHouse-User": readonlyUser(db.database), "X-ClickHouse-Key": PASSWORD },
			body: `SELECT count(), sum(cityHash64(*)) FROM ${view}`,
		});
		const body = await response.text();
		expect(response.ok, `${view}: ${body}`).toBe(true);
		const used = Number(JSON.parse(response.headers.get("x-clickhouse-summary")!).memory_usage);
		expect(used, view).toBeGreaterThan(0);
		return used;
	};
	// Half the limit, so that production can double again: these held 10 to 350 MB when written, and the views they
	// replaced up to 2 GB.
	for (const view of [
		"v_quests",
		"v_milestones",
		"v_burndown",
		"v_sized_sessions",
		"ui_spend",
		"ui_ingestion_health",
		"v_spend_windows",
		"v_stream_freshness",
		"v_workflow_red_streaks",
	])
		expect(await memory(view), view).toBeLessThan(500_000_000);
	// Its lifetime of PRs and their sessions takes more, but must still answer.
	await memory("ui_writer_pulls");
});
