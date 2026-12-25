import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { query, SCHEMA_SQL } from "@kixel-ai/quest-cli/telemetry/query";
import { type PostedRuling, parseReviews, QUERY_LIMIT } from "@kixel-ai/quest-core";
import { ingestTokens, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { DATABASE, migrate, migrations, READONLY_USER, statements } from "@kixel-ai/quest-server/migrate";
import { handleQuery } from "@kixel-ai/quest-server/query";
import { reviews } from "@kixel-ai/quest-server/rows";
import { ClickHouseError, type Connection, exec, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { startClickHouse, type TestServer } from "@kixel-ai/quest-server/test/clickhouse";
import {
	admit,
	breakage,
	DAY,
	finding,
	iso,
	pull,
	repositoryId,
	reviewRun,
	round,
	session,
	sha,
	snapshot,
} from "@kixel-ai/quest-server/test/seed";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";

// One relative literal, so `workspace = "js"` reads the server's migrations into this package's digest.
const MIGRATIONS = join(import.meta.dir, "../../packages/server/migrations");
const PASSWORD = "reader-secret";
const TOKEN = "query-token";
/** `row` without the repository ID `0017` added, as a writer from before it sent. */
const beforeIds = ({ repository_id: _, ...row }: Record<string, unknown>) => row;
/** When a queue poll and a gate run from before arrival times were recorded took place. */
const LEGACY_AT = "2026-01-02T03:04:05.678Z";
const LEGACY_CUTOVER_CHECKSUM = "306b9da152b956ebff2c4f4e7daa54aed1ab4258d5c852e48fbb4d841f6412a8";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

let server: TestServer;
let db: Connection;
let reader: Connection;
let http: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(async () => {
	server = await startClickHouse();
	db = { ...server.admin, database: DATABASE };
	reader = { url: server.admin.url, user: READONLY_USER, password: PASSWORD, database: DATABASE };
	await server.phase("migrate", async () => {
		const list = migrations();
		expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: list.map((m) => m.version) });
		const start = iso(Date.now() - DAY);
		const end = iso(Date.parse(start) + 1000);
		await insert(db, "sessions", [
			beforeIds(
				session({
					session: "legacy-host-metrics",
					raw: JSON.stringify({
						shell: [{ calls: [{ command: "git log", start, end }], cpu: 150, shared: true }],
					}),
				}),
			),
		]);
		await insert(db, "queue_snapshots", [
			{
				repository_id: 1,
				repository: "legacy/queue",
				base: "main",
				at: LEGACY_AT,
				entries: [],
				ingested_at: LEGACY_AT,
			},
		]);
		await insert(db, "host_gate_runs", [
			{
				person: "dev",
				host: "legacy-gates",
				event_id: "g",
				start: LEGACY_AT,
				end: LEGACY_AT,
				context: "manual",
				ingested_at: LEGACY_AT,
			},
		]);
		await insert(db, "review_runs", [reviewRun({ repository: "legacy/unverified", review_status: "SC_legacy" })]);
	});
	await insert(db, "sessions", [
		session({ repository: "query/sessions", session: "query-a", cost: 1.5 }),
		session({ repository: "query/sessions", session: "query-b", cost: 2 }),
	]);
	http = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		...routes({
			query: { readonly: reader, tokens: tokenDigests(`${digest("other")},${digest(TOKEN)}`) },
			// An ingest token is not a query token.
			ingest: {
				db,
				tokens: ingestTokens(`kixelated:1@workstation=${digest("ingest-token")}`),
				oidc: null,
				now: Date.now,
			},
		}),
	});
	origin = http.url.origin;
});

afterAll(async () => {
	await http?.stop(true);
	await server?.stop();
});

/** Rows of `sql` as the read-only user, as `/api/query` would run it. */
const read = <T = Record<string, unknown>>(sql: string) => rows<T>(reader, sql);

test("upgrading leaves historical runs without proof out of checkpoint recovery", async () => {
	expect(await read("SELECT push_verified FROM v_review_runs WHERE repository = 'legacy/unverified'")).toEqual([
		{ push_verified: null },
	]);
	expect(await read("SELECT number FROM verified_review_runs WHERE repository = 'legacy/unverified'")).toEqual([]);
});

test("rows from before arrival times were recorded arrive at their observation, and new rows on receipt", async () => {
	const arrivals = () =>
		read<{ stream: string; legacy: number }>(`SELECT * FROM (SELECT 'queue' AS stream, ingested_at = at AS legacy
			FROM queue_snapshots FINAL WHERE repository = 'legacy/queue'
			UNION ALL SELECT 'gates', ingested_at = end FROM host_gate_runs FINAL WHERE host = 'legacy-gates') ORDER BY stream`);
	expect(await arrivals()).toEqual([
		{ stream: "gates", legacy: 1 },
		{ stream: "queue", legacy: 1 },
	]);
	await insert(db, "queue_snapshots", [
		{ repository_id: 1, repository: "legacy/queue", base: "main", at: iso(Date.parse(LEGACY_AT) + 1), entries: [] },
	]);
	await insert(db, "host_gate_runs", [
		{ person: "dev", host: "legacy-gates", event_id: "g", start: LEGACY_AT, end: LEGACY_AT, context: "manual" },
	]);
	expect(await arrivals()).toEqual([
		{ stream: "gates", legacy: 0 },
		{ stream: "queue", legacy: 0 },
	]);
});

test("a second run applies nothing and keeps the read-only password", async () => {
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await read("SELECT 1 AS one")).toEqual([{ one: 1 }]);
});

/** The schema migrations recorded, to show a run re-applied none. */
const recorded = () =>
	rows<{ version: number; checksum: string }>(
		db,
		"SELECT version, checksum FROM schema_migrations FINAL ORDER BY version",
	);

/** Every grant to the read-only role and user. */
const readerGrants = () =>
	rows(
		db,
		`SELECT user_name, role_name, access_type, database, table, column, is_partial_revoke, grant_option
			FROM system.grants WHERE role_name = 'quest_reader' OR user_name = '${READONLY_USER}'
			ORDER BY ALL`,
	);

/** The read-only role granted to its user, and whether it is a default role. */
const readerRoles = () =>
	rows(
		db,
		`SELECT granted_role_name, granted_role_is_default FROM system.role_grants WHERE user_name = '${READONLY_USER}'`,
	);

/** `sql` as the read-only user fails with a ClickHouse access or read-only refusal. */
const refusedToReader = async (sql: string) => {
	const error = await exec(reader, sql).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(ClickHouseError);
	expect((error as ClickHouseError).body).toMatch(/READONLY|ACCESS_DENIED/);
};

test("restarts after a database-only restore recreate the read-only role and user without re-applying migrations", async () => {
	const before = await recorded();
	const grants = await readerGrants();
	const roles = await readerRoles();
	expect(roles).toEqual([{ granted_role_name: "quest_reader", granted_role_is_default: 1 }]);
	// A `BACKUP DATABASE quest` restore onto a fresh server brings back the tables and `schema_migrations` only.
	await exec(db, `DROP USER ${READONLY_USER}`);
	await exec(db, "DROP ROLE quest_reader");
	await exec(db, "DROP SETTINGS PROFILE quest_reader");
	for (let restart = 0; restart < 2; restart++) expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await recorded()).toEqual(before);
	expect(await readerGrants()).toEqual(grants);
	expect(await readerRoles()).toEqual(roles);
	expect(await read("SELECT count() > 0 AS any FROM sessions")).toEqual([{ any: 1 }]);
	await refusedToReader("INSERT INTO sessions (harness, session) VALUES ('x', 'y')");
	await refusedToReader("CREATE TABLE t (a UInt8) ENGINE = Memory");
});

test("a restart resets drifted read-only grants and settings", async () => {
	const grants = await readerGrants();
	await exec(db, "GRANT INSERT ON quest.* TO quest_reader");
	await exec(db, `GRANT CREATE TABLE ON quest.* TO ${READONLY_USER}`);
	await exec(db, "ALTER SETTINGS PROFILE quest_reader SETTINGS readonly = 0, max_execution_time = 100");
	expect(await readerGrants()).not.toEqual(grants);
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await readerGrants()).toEqual(grants);
	expect(grants).toEqual([
		expect.objectContaining({ role_name: "quest_reader", access_type: "SELECT", database: DATABASE, table: null }),
	]);
	await refusedToReader("INSERT INTO sessions (harness, session) VALUES ('x', 'y')");
	await refusedToReader("CREATE TABLE t (a UInt8) ENGINE = Memory");
	expect(await read("SELECT value FROM system.settings WHERE name = 'max_execution_time'")).toEqual([{ value: "10" }]);
});

test("a run refuses an applied migration that changed, or one the server lacks", async () => {
	const changed = migrations().map((m, i) => (i === 0 ? { ...m, checksum: "0".repeat(64) } : m));
	await expect(migrate(server.admin, PASSWORD, changed)).rejects.toThrow(/changed after it was applied/);
	await expect(migrate(server.admin, PASSWORD, migrations().slice(0, -1))).rejects.toThrow(/which this server lacks/);
});

test("rebaselining a pre-squash ledger preserves pulls and drops dead tables", async () => {
	const legacyServer = await startClickHouse();
	try {
		const legacyDb = { ...legacyServer.admin, database: DATABASE };
		const list = migrations();
		await migrate(legacyServer.admin, PASSWORD);
		await insert(legacyDb, "pulls", [
			pull({
				repository: "legacy/rebaseline",
				repository_id: 123,
				head_repository: "legacy/rebaseline",
				head_repository_id: 123,
			}),
		]);
		const before = await rows(legacyDb, "SELECT repository_id, number, title, head_repository_id FROM pulls FINAL");
		for (const table of ["otel_spans", "breakages", "transcripts"])
			await exec(legacyDb, `CREATE TABLE ${table} (id UInt8) ENGINE = Memory`);
		await exec(legacyDb, "TRUNCATE TABLE schema_migrations");
		await insert(
			legacyDb,
			"schema_migrations",
			Array.from({ length: 69 }, (_, index) => ({
				version: index + 1,
				name: `legacy_${index + 1}`,
				checksum: index === 68 ? LEGACY_CUTOVER_CHECKSUM : "0".repeat(64),
			})),
		);

		expect(await migrate(legacyServer.admin, PASSWORD)).toEqual({
			applied: list.map((migration) => migration.version),
		});
		expect(
			await rows(
				legacyDb,
				"SELECT version, name FROM schema_migrations FINAL WHERE version IN (1, 2) ORDER BY version",
			),
		).toEqual([
			{ version: 1, name: "schema" },
			{ version: 2, name: "drop_dead_tables" },
		]);
		expect(await rows(legacyDb, "SELECT repository_id, number, title, head_repository_id FROM pulls FINAL")).toEqual(
			before,
		);
		expect(
			await rows(
				legacyDb,
				"SELECT name FROM system.tables WHERE database = currentDatabase() AND name IN ('otel_spans', 'breakages', 'transcripts')",
			),
		).toEqual([]);
	} finally {
		await legacyServer.stop();
	}
});

test("an interrupted legacy ledger completes its rewrite", async () => {
	const legacyServer = await startClickHouse();
	try {
		const legacyDb = { ...legacyServer.admin, database: DATABASE };
		const schema = migrations()[0]!;
		await migrate(legacyServer.admin, PASSWORD);
		await insert(legacyDb, "pulls", [
			pull({
				repository: "legacy/interrupted",
				repository_id: 456,
				head_repository: "legacy/interrupted",
				head_repository_id: 456,
			}),
		]);
		const before = await rows(legacyDb, "SELECT repository_id, number, title, head_repository_id FROM pulls FINAL");
		await exec(legacyDb, "TRUNCATE TABLE schema_migrations");
		await insert(legacyDb, "schema_migrations", [
			{ version: 1, name: schema.name, checksum: schema.checksum },
			...Array.from({ length: 68 }, (_, index) => ({
				version: index + 2,
				name: `legacy_${index + 2}`,
				checksum: index === 67 ? LEGACY_CUTOVER_CHECKSUM : "0".repeat(64),
			})),
		]);
		expect(await migrate(legacyServer.admin, PASSWORD)).toEqual({
			applied: migrations()
				.slice(1)
				.map((m) => m.version),
		});
		expect(await rows(legacyDb, "SELECT repository_id, number, title, head_repository_id FROM pulls FINAL")).toEqual(
			before,
		);
		expect(await rows(legacyDb, "SELECT version FROM schema_migrations FINAL ORDER BY version")).toEqual(
			migrations().map(({ version }) => ({ version })),
		);
	} finally {
		await legacyServer.stop();
	}
});

test("legacy shell views stay absent while shell groups remain materialized", async () => {
	expect(
		await read(`SELECT name FROM system.tables WHERE database = currentDatabase()
			AND name IN ('ui_shell_cpu', 'ui_shell_exits', 'v_shell_cpu', 'v_shell_groups', 'ui_reviewers')`),
	).toEqual([]);
	expect(
		await read(`SELECT g.cpu_ms AS cpu_ms, g.shared AS shared, g.calls[1].command AS command
			FROM sessions FINAL ARRAY JOIN shell_groups AS g WHERE session = 'legacy-host-metrics'`),
	).toEqual([{ cpu_ms: 150, shared: true, command: "git log" }]);
});

test("replaying the clean schema on populated tables is a no-op", async () => {
	const beforeRows = await rows(
		db,
		"SELECT harness, session, repository FROM sessions FINAL ORDER BY harness, session",
	);
	const before = await schemaSnapshot(db);
	for (const statement of statements(readFileSync(join(MIGRATIONS, "0001_schema.sql"), "utf8")))
		await exec(db, statement);
	expect(await rows(db, "SELECT harness, session, repository FROM sessions FINAL ORDER BY harness, session")).toEqual(
		beforeRows,
	);
	expect(await schemaSnapshot(db)).toEqual(before);
});

async function schemaSnapshot(connection: Connection, legacy = false) {
	const excluded = `('schema_migrations', 'otel_spans', 'breakages', 'transcripts', 'junit_results'${legacy ? ", 'v_review_scores', 'holds', 'v_hold_owners', 'v_pr_benchmark', 'ui_pr_benchmark', 'v_alert_funnel', 'ui_alert_health', 'v_repositories', 'v_archived_repositories', 'v_breakage_lookup', 'v_breakage_links'" : ""})`;
	return {
		columns: await rows(
			connection,
			`SELECT table, name, type, default_kind, default_expression, comment
			FROM system.columns WHERE database = currentDatabase() AND table NOT IN ${excluded}
			${legacy ? "AND name != 'unneeded' AND NOT (table = 'v_finding_outcomes' AND name LIKE 'carried_%')" : ""}
			AND NOT startsWith(table, '.inner_id.') ORDER BY table, name`,
		),
		tables: await rows<{ name: string; create_table_query: string }>(
			connection,
			`SELECT name, engine_full, sorting_key, primary_key, create_table_query
			FROM system.tables WHERE database = currentDatabase() AND name NOT IN ${excluded}
			AND NOT startsWith(name, '.inner_id.') ORDER BY name`,
		),
	};
}

test("legacy and consolidated schemas have identical ClickHouse definitions", async () => {
	const legacy = await startClickHouse();
	try {
		const legacyDb = { ...legacy.admin, database: DATABASE };
		await exec(legacy.admin, `CREATE DATABASE ${DATABASE}`);
		// Concatenated migrations 0001 through 0069 from main at the deployed 0069 tip, gzipped for source-only builds.
		const sql = gunzipSync(readFileSync(join(import.meta.dir, "legacy.sql.gz"))).toString();
		// All legacy refreshable views are later dropped. Skip their initial refresh on the empty database.
		const ddl = sql.replace(/^(REFRESH EVERY .*\nENGINE = .*)\nAS /gm, "$1\nEMPTY AS ");
		for (const statement of statements(ddl)) await exec(legacyDb, statement);
		// A deployed legacy schema takes the migrations since the cutover too.
		for (const { sql, version } of migrations())
			if (version > 5) for (const statement of statements(sql)) await exec(legacyDb, statement);
		const expected = await schemaSnapshot(legacyDb, true);
		const actual = await schemaSnapshot(db, true);
		expect(actual.columns).toEqual(expected.columns);
		// ClickHouse froze the wildcard before ingested_at existed. Recreating the view must exclude it.
		const gate = expected.tables.find((table) => table.name === "v_host_gate_runs")!;
		gate.create_table_query = gate.create_table_query.replace(
			"g.* EXCEPT repository,",
			"g.* EXCEPT (repository, ingested_at),",
		);
		const comparable = (tables: typeof actual.tables) =>
			tables.filter(
				(table) =>
					![
						"v_sessions",
						"v_priced_sessions",
						"v_sized_sessions",
						"v_subscription_multipliers",
						"ui_prompt_cache",
						"v_escaped_bugs",
						"v_quests",
						"v_milestones",
						"v_burndown",
						"v_open_prs",
						"v_decision_convergence",
						"v_merge_outcomes",
						"review_runs",
						"v_finding_outcomes",
						"v_review_runs",
						"ui_reviewer_pulls",
						"ui_ingestion_health",
						// Refreshed views that now read v_breakage_links.
						"ui_bugs",
						"ui_culprits",
						"ui_merges",
						"ui_rules_deltas",
						"ui_writer_pulls",
						"v_model_cells",
						"v_pr_cost",
					].includes(table.name),
			);
		expect(comparable(actual.tables)).toEqual(comparable(expected.tables));
	} finally {
		await legacy.stop();
	}
});

test("the consolidated schema migration can run twice", async () => {
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
});

test("migration files are numbered from 1 without gaps and split into statements", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "0001_a.sql"), "SELECT 1;\n");
	writeFileSync(join(dir, "0003_c.sql"), "SELECT 3;\n");
	expect(() => migrations(dir)).toThrow(/migration 2 is missing/);
	writeFileSync(join(dir, "2_bad.sql"), "");
	expect(() => migrations(dir)).toThrow(/NNNN_name.sql/);
	expect(statements("-- head\nSELECT ';' AS a,\n\t1;\n\n-- only a comment\nSELECT 2;\n")).toEqual([
		"-- head\nSELECT ';' AS a,\n\t1",
		"-- only a comment\nSELECT 2",
	]);
	expect(() => statements("SELECT 1;\nSELECT 2")).toThrow(/lacks its `;`/);
	// Every shipped migration splits cleanly, each statement idempotent so a failed run can run again; a guard only reads.
	for (const file of readdirSync(MIGRATIONS)) {
		const sql = readFileSync(join(MIGRATIONS, file), "utf8");
		for (const statement of statements(sql))
			expect(statement).toMatch(
				/\b(IF NOT EXISTS|IF EXISTS|OR REPLACE|GRANT|REVOKE|ALTER USER|MATERIALIZE COLUMN|throwIf|INSERT INTO (\w+)\s[^;]*NOT IN \(\s*SELECT [^;]* FROM \2)\b/,
			);
	}
});

test("the read-only user can neither write, change its limits, nor reach outside the schema", async () => {
	const refused = async (sql: string, params: Record<string, string> = {}) => {
		const error = await exec(reader, sql, params).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ClickHouseError);
		return (error as ClickHouseError).body;
	};
	expect(await refused("INSERT INTO sessions (harness, session) VALUES ('x', 'y')")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("CREATE TABLE t (a UInt8) ENGINE = Memory")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("DROP TABLE sessions")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("ALTER TABLE sessions DELETE WHERE 1")).toMatch(/READONLY|ACCESS_DENIED/);
	expect(await refused("SELECT 1 SETTINGS max_execution_time = 100")).toMatch(/READONLY/);
	expect(await refused("SELECT 1", { max_result_rows: "0" })).toMatch(/READONLY/);
	expect(await refused("SELECT * FROM url('http://127.0.0.1:1/', LineAsString)")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT * FROM file('x', LineAsString)")).toMatch(/ACCESS_DENIED/);
	// Other users' running statements and accounts stay out of reach.
	expect(await refused("SELECT query FROM system.processes")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT name FROM system.users")).toMatch(/ACCESS_DENIED/);
	expect(await refused("SELECT number FROM numbers(200000)")).toMatch(/TOO_MANY_ROWS_OR_BYTES/);
	const settings = await read<{ name: string; value: string }>(
		"SELECT name, value FROM system.settings WHERE name IN ('readonly', 'max_execution_time', 'max_memory_usage', 'final', 'join_algorithm', 'compile_expressions', 'compile_aggregate_expressions', 'compile_sort_description') ORDER BY name",
	);
	expect(settings).toEqual([
		{ name: "compile_aggregate_expressions", value: "0" },
		{ name: "compile_expressions", value: "0" },
		{ name: "compile_sort_description", value: "0" },
		{ name: "final", value: "1" },
		{ name: "join_algorithm", value: "hash" },
		{ name: "max_execution_time", value: "10" },
		{ name: "max_memory_usage", value: "1000000000" },
		{ name: "readonly", value: "1" },
	]);
});

test("the obsolete dashboard user and its settings are gone after upgrading", async () => {
	for (const table of ["users", "settings_profiles"])
		expect(await rows(db, `SELECT name FROM system.${table} WHERE name = 'quest_grafana'`)).toEqual([]);
});

test("sessions read deduplicated, as views and as raw tables, the latest resend winning", async () => {
	const repository = "dedup/sessions";
	await insert(db, "sessions", [session({ repository, session: "a", cost: 1, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "a", cost: 2, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "b", cost: 3, pulls: [5, 6] })]);
	const where = `WHERE repository = '${repository}' ORDER BY session`;
	expect(await read(`SELECT session, cost FROM v_sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(await read(`SELECT session, cost FROM sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(
		await read(
			`SELECT session, number, cost FROM v_session_pulls WHERE repository = '${repository}' ORDER BY session, number`,
		),
	).toEqual([
		{ session: "a", number: 5, cost: 2 },
		{ session: "b", number: 5, cost: 1.5 },
		{ session: "b", number: 6, cost: 1.5 },
	]);
});

test("v_sessions totals each wait kind", async () => {
	const repository = "waits/sessions";
	const at = Date.now() - DAY;
	const wait = (kind: string, ms: number) => ({ kind, start: iso(at), end: iso(at + ms), until: null });
	await insert(db, "sessions", [
		session({
			repository,
			waits: [wait("gate-queue", 1000), wait("gate-queue", 500), wait("person", 7000), wait("pull", 3000)],
		}),
	]);
	expect(
		await read(
			`SELECT gate_queue_ms, gate_run_ms, pull_wait_ms, merge_queue_wait_ms, person_wait_ms, duration_ms FROM v_sessions WHERE repository = '${repository}'`,
		),
	).toEqual([
		{
			gate_queue_ms: 1500,
			gate_run_ms: 0,
			pull_wait_ms: 3000,
			merge_queue_wait_ms: 0,
			person_wait_ms: 7000,
			duration_ms: 60000,
		},
	]);
});

/** Insert snapshots, each as its tree row and its quests. */
async function snapshots(list: ReturnType<typeof snapshot>[]) {
	await insert(
		db,
		"quest_trees",
		list.map((s) => s.tree),
	);
	const quests = list.flatMap((s) => s.quests);
	if (quests.length > 0) await insert(db, "quest_snapshots", quests);
}

test("v_quests holds exactly each repository's latest snapshot, a retried batch and an emptied tree included", async () => {
	const now = Date.now();
	const latest = snapshot("state/a", 2, now - DAY, [
		{ path: "quest/m0/a.md", state: "claimed" },
		{ path: "quest/m0/b.md" },
	]);
	await snapshots([
		snapshot("state/a", 1, now - 2 * DAY, [{ path: "quest/m0/a.md" }, { path: "quest/m0/gone.md" }]),
		latest,
		snapshot("state/b", 3, now - 2 * DAY, [{ path: "quest/m0/c.md" }]),
		snapshot("state/b", 4, now - DAY, []),
	]);
	await insert(db, "pulls", [pull({ repository: "state/a", quest: "quest/m0/a.md" })]);
	// The ingest retried the latest batch.
	await snapshots([latest]);
	expect(
		await read(
			"SELECT repository, path, state, commit FROM v_quests WHERE startsWith(repository, 'state/') ORDER BY repository, path",
		),
	).toEqual([
		{ repository: "state/a", path: "quest/m0/a.md", state: "claimed", commit: sha(2) },
		{ repository: "state/a", path: "quest/m0/b.md", state: "ready", commit: sha(2) },
	]);
});

test("v_quests matches a reference model over shuffled, repeated snapshot inserts", async () => {
	// A small LCG, so a failure reproduces.
	let seed = 7;
	const random = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed % n;
	};
	const now = Date.now();
	const all: ReturnType<typeof snapshot>[] = [];
	const expected = new Map<string, string[]>();
	for (let r = 0; r < 4; r++) {
		const repository = `model/${r}`;
		let newest: string[] = [];
		for (let c = 0; c < 6; c++) {
			const paths = Array.from({ length: random(5) }, (_, i) => `quest/m${random(2)}/${c}-${i}.md`);
			all.push(
				snapshot(
					repository,
					r * 100 + c,
					now - (10 - c) * DAY,
					[...new Set(paths)].map((path) => ({ path })),
				),
			);
			newest = [...new Set(paths)].sort();
		}
		expected.set(repository, newest);
	}
	// Shuffled, with some batches sent twice, as redelivered pushes would.
	const order = [...all, ...all.filter(() => random(3) === 0)];
	for (let i = order.length - 1; i > 0; i--) {
		const j = random(i + 1);
		[order[i], order[j]] = [order[j]!, order[i]!];
	}
	for (const batch of order) await snapshots([batch]);
	const got = await read<{ repository: string; path: string }>(
		"SELECT repository, path FROM v_quests WHERE startsWith(repository, 'model/') ORDER BY repository, path",
	);
	for (const [repository, paths] of expected)
		expect(got.filter((row) => row.repository === repository).map((row) => row.path)).toEqual(paths);
	expect(got.length).toBe([...expected.values()].flat().length);
});

test("v_milestones counts current quests by state and size and its 7-day burn; v_burndown counts each day", async () => {
	const now = Date.now();
	const repository = "burn/a";
	await snapshots([
		snapshot(repository, 1, now - 9 * DAY, [
			{ path: "quest/m0/1.md" },
			{ path: "quest/m0/2.md" },
			{ path: "quest/m0/3.md" },
			{ path: "quest/m0/4.md" },
			{ path: "quest/m0/epic/README.md", kind: "epic" },
			// Emptied within the 7 days: still listed, at 0 quests.
			{ path: "quest/m2/6.md", milestone: "m2" },
		]),
		snapshot(repository, 2, now - DAY, [
			{ path: "quest/m0/1.md", state: "claimed", size: "S" },
			{ path: "quest/m0/2.md", state: "waiting" },
			{ path: "quest/m1/5.md", milestone: "m1", size: "L" },
		]),
	]);
	await insert(db, "pulls", [pull({ repository, quest: "quest/m0/1.md" })]);
	expect(
		await read(
			`SELECT milestone, quests, ready, claimed, waiting, s, m, l, quests_7d_ago, burned_7d FROM v_milestones WHERE repository = '${repository}' ORDER BY milestone`,
		),
	).toEqual([
		{
			milestone: "m0",
			quests: 2,
			ready: 0,
			claimed: 1,
			waiting: 1,
			s: 1,
			m: 1,
			l: 0,
			quests_7d_ago: 4,
			burned_7d: 2,
		},
		{
			milestone: "m1",
			quests: 1,
			ready: 1,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 1,
			quests_7d_ago: null,
			burned_7d: null,
		},
		{
			milestone: "m2",
			quests: 0,
			ready: 0,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 0,
			quests_7d_ago: 1,
			burned_7d: 1,
		},
	]);
	expect(
		await read(
			`SELECT milestone, quests, delta FROM v_burndown WHERE repository = '${repository}' ORDER BY milestone, day`,
		),
	).toEqual([
		{ milestone: "m0", quests: 4, delta: 0 },
		{ milestone: "m0", quests: 2, delta: -2 },
		{ milestone: "m1", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 0, delta: -1 },
	]);
});

test("an archived repository leaves the quest, open PR and backlog views until unarchived, and keeps its landed PRs", async () => {
	const repository = "archived/a";
	const now = Date.now();
	await admit(db, repository);
	await snapshots([
		snapshot(repository, 1, now - 9 * DAY, [{ path: "quest/m0/1.md" }]),
		snapshot(repository, 2, now - DAY, [{ path: "quest/m0/2.md" }]),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1 }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - DAY) }),
	]);
	const present = async () => {
		const out: Record<string, boolean> = {};
		for (const view of ["v_quests", "v_milestones", "v_burndown", "v_open_prs", "v_landed"])
			out[view] = (await read(`SELECT 1 FROM ${view} WHERE repository = '${repository}' LIMIT 1`)).length > 0;
		return out;
	};
	const live = { v_quests: true, v_milestones: true, v_burndown: true, v_open_prs: true, v_landed: true };
	expect(await present()).toEqual(live);
	const archive = (archived: boolean, at: number) =>
		insert(db, "app_repositories", [
			{ repository_id: repositoryId(repository), installation: 1, admitted: true, archived, at: iso(at) },
		]);
	await archive(true, now - 2000);
	expect(await present()).toEqual({
		v_quests: false,
		v_milestones: false,
		v_burndown: false,
		v_open_prs: false,
		v_landed: true,
	});
	await archive(false, now - 1000);
	expect(await present()).toEqual(live);
});

test("v_open_prs keeps each open PR's newest state and the review on its current head, an imported one's included", async () => {
	const repository = "prs/a";
	const now = Date.now();
	await admit(db, repository);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			title: "new",
			head_sha: sha(11),
			updated_at: iso(now - DAY),
			waits: ["Maintainer: x"],
		}),
	]);
	// A redelivered older event arrives later and must not win.
	await insert(db, "pulls", [
		pull({ repository, number: 1, title: "old", head_sha: sha(10), updated_at: iso(now - 2 * DAY) }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - DAY) }),
		pull({ repository, number: 3, draft: true, head_sha: sha(30) }),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(10), outcome: "findings open" }),
		reviewRun({ repository, number: 1, head: sha(11), outcome: "passed", tier: "low" }),
		// An import from before reviews named their repository's ID resolves by the name it was posted under.
		reviewRun({
			repository,
			repository_id: repositoryId(repository),
			number: 3,
			head: sha(30),
			outcome: "findings open",
			tier: "high",
		}),
	]);
	expect(
		await read(
			`SELECT number, title, draft, waiting, review_outcome, review_tier, url FROM v_open_prs WHERE repository = '${repository}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "new",
			draft: false,
			waiting: 1,
			review_outcome: "passed",
			review_tier: "low",
			url: "https://github.com/prs/a/pull/1",
		},
		{
			number: 3,
			title: "A PR",
			draft: true,
			waiting: 0,
			review_outcome: "findings open",
			review_tier: "high",
			url: "https://github.com/prs/a/pull/3",
		},
	]);
});

test("v_pr_cost splits spend by role and charges follow-up fixes to their culprits, across repositories", async () => {
	const a = "cost/a";
	const b = "cost/b";
	await admit(db, a, b);
	await insert(db, "sessions", [
		session({ repository: a, session: "w", role: "implementing", pulls: [1], cost: 2 }),
		session({ repository: a, session: "r", role: "reviewing", pulls: [1, 3], cost: 1 }),
		session({ repository: a, session: "i", role: "iterating", pulls: [1], cost: 0.25 }),
		// An ad-hoc session on the PR counts in its total spend but in no role column.
		session({ repository: a, session: "ad", role: "interactive", pulls: [1], cost: 0.5 }),
		session({ repository: a, session: "f", role: "implementing", pulls: [2], cost: 3 }),
		session({ repository: b, session: "x", role: "implementing", pulls: [7], cost: 4 }),
	]);
	await insert(db, "pulls", [pull({ repository: a, number: 1, title: "culprit", state: "merged" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 1, fix_repository: a, fix: 2 }),
		// One fix in another repository naming two culprits: half its spend each.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7 }),
		breakage({ repository: a, culprit: 3, fix_repository: b, fix: 7 }),
		// The same fix closing a second incident of culprit 1 is still one fix of two culprits.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7, incident: "second" }),
	]);
	expect(
		await read(
			`SELECT number, title, sessions, cost, writing_cost, review_cost, iterate_cost, fixes, fix_cost, total_cost FROM v_pr_cost WHERE repository = '${a}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "culprit",
			sessions: 4,
			cost: 3.25,
			writing_cost: 2,
			review_cost: 0.5,
			iterate_cost: 0.25,
			fixes: 2,
			fix_cost: 5,
			total_cost: 8.25,
		},
		{
			number: 2,
			title: null,
			sessions: 1,
			cost: 3,
			writing_cost: 3,
			review_cost: 0,
			iterate_cost: 0,
			fixes: 0,
			fix_cost: 0,
			total_cost: 3,
		},
		{
			number: 3,
			title: null,
			sessions: 1,
			cost: 0.5,
			writing_cost: 0,
			review_cost: 0.5,
			iterate_cost: 0,
			fixes: 1,
			fix_cost: 2,
			total_cost: 2.5,
		},
	]);
});

test("v_escaped_bugs joins culprit writers, reviewers, finder, and a cross-repository fix; a fix closes its incident", async () => {
	const a = "bugs/a";
	const b = "bugs/b";
	await admit(db, a, b);
	const merged = Date.now() - 10 * DAY;
	await insert(db, "sessions", [
		session({
			repository: a,
			session: "w",
			role: "implementing",
			pulls: [1],
			model: "claude-opus-5-5",
			effort: "high",
		}),
		session({ repository: b, session: "f", role: "implementing", pulls: [9], cost: 1.5 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository: a, number: 1, harness: "codex", session: "r1", model: "gpt", effort: "high" }),
		round({
			repository: a,
			number: 1,
			harness: "agy",
			session: "r2",
			model: "gemini",
			effort: "high",
			seat: "shadow",
		}),
	]);
	// An incident reported before its fix, then the fix naming it.
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 0, fix_repository: a, fix: 0, incident: "deploy-1" }),
	]);
	await insert(db, "breakage_reports", [
		breakage({
			repository: a,
			culprit: 1,
			culprit_merged: iso(merged),
			culprit_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			at: iso(merged + 2 * DAY),
		}),
	]);
	expect(
		await read(
			`SELECT culprit, fix_repository, fix, incident, found, recorded_writers, session_writers, round_reviewers, days_to_find, fix_cost, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${a}'`,
		),
	).toEqual([
		{
			culprit: 1,
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			recorded_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			session_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			round_reviewers: [{ harness: "codex", model: "gpt", effort: "high" }],
			days_to_find: 2,
			fix_cost: 1.5,
			cross_repository: true,
		},
	]);
	// An incident no fix has closed yet names no culprit, no fix, and no other repository.
	await insert(db, "breakage_reports", [
		breakage({ repository: b, culprit: 0, fix_repository: "", fix: 0, incident: "alert-2" }),
	]);
	expect(
		await read(`SELECT culprit, fix, incident, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${b}'`),
	).toEqual([{ culprit: null, fix: null, incident: "alert-2", cross_repository: false }]);
});

test("v_model_cells reports a cell's spend, review rounds, first-round findings, and 7-day escaped-bug rate", async () => {
	const repository = "cells/a";
	const now = Date.now();
	const model = "cells-model";
	await admit(db, repository, "kixel-ai/quest");
	await insert(db, "sessions", [
		session({ repository, session: "1", pulls: [1], cost: 1, model, size: "S", effort: "low" }),
		session({ repository, session: "2", pulls: [2], cost: 3, model, size: "S", effort: "low" }),
		session({ repository, session: "3", pulls: [3], cost: 2, model, size: "S", effort: "low" }),
		// Not reviewed yet: neither a round nor a zero in the per-PR means.
		session({ repository, session: "4", pulls: [4, 5], cost: 2, model, size: "S", effort: "low" }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		// Merged too recently to count toward the rate.
		pull({ repository, number: 3, state: "merged", merged_at: iso(now - DAY) }),
		// Closed recently, but only the first head actually landed eight days ago.
		...[4, 5].map((number) => pull({ repository, number, state: "closed", closed_at: iso(now - DAY) })),
	]);
	await insert(
		db,
		"queue_landings",
		[4, 5].map((number) => ({
			repository,
			repository_id: repositoryId(repository),
			number,
			base: "main",
			candidate: sha(number === 4 ? 1 : 9),
			at: iso(now - 8 * DAY),
		})),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "a", round: 1, findings: 2 }),
		round({ repository, number: 1, session: "a", round: 2, findings: 0 }),
		round({ repository, number: 1, session: "b", round: 1, findings: 5, seat: "shadow" }),
		round({ repository, number: 2, session: "c", round: 1, findings: 0 }),
	]);
	// Pull 3's low-risk run passed with no rounds, which counts as none.
	await insert(
		db,
		"review_runs",
		[1, 2, 3].map((number) => reviewRun({ repository, number, head: sha(number) })),
	);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: iso(now - 20 * DAY), fix: 10, at: iso(now - 18 * DAY) }),
		// Another escape on the same PR counts once in both the numerator and denominator.
		breakage({ repository, culprit: 1, culprit_merged: iso(now - 20 * DAY), fix: 14, at: iso(now - 17 * DAY) }),
		// Found after its 7-day window: not an escape the rate counts.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 11, at: iso(now - 5 * DAY) }),
		// Found before it merged, by a fix opened while it was still open: no escape either.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 12, at: iso(now - 21 * DAY) }),
		breakage({ repository, culprit: 4, culprit_merged: null, fix: 13, at: iso(now - DAY) }),
	]);
	expect(
		await read(
			`SELECT size, role, effort, sessions, cost, cost_per_session, pulls, reviewed_pulls, rounds_per_pull, first_round_findings_per_pull, merged_7d, escaped_7d, escaped_rate_7d FROM v_model_cells WHERE model = '${model}'`,
		),
	).toEqual([
		{
			size: "S",
			role: "implementing",
			effort: "low",
			sessions: 4,
			cost: 8,
			cost_per_session: 2,
			pulls: 5,
			reviewed_pulls: 3,
			rounds_per_pull: 1,
			first_round_findings_per_pull: 2 / 3,
			merged_7d: 3,
			escaped_7d: 2,
			escaped_rate_7d: 2 / 3,
		},
	]);
});

test("v_host_health derives utilization, gate waits, cache savings, and the lowest quota headroom", async () => {
	const host = "health-host";
	const hour = "2026-11-30 10:00:00";
	await insert(db, "host_metrics", [
		{
			host,
			hour,
			cores: 4,
			memory_bytes: 1000,
			cpu_ms: 7_200_000,
			memory_avg_bytes: 250,
			memory_peak_bytes: 900,
			psi_cpu_ms: 360_000,
			psi_memory_ms: 0,
			psi_io_ms: 0,
			disk_read_bytes: 0,
			disk_write_bytes: 0,
			net_rx_bytes: 0,
			net_tx_bytes: 0,
			gate_runs: 4,
			gate_queue_ms: 2000,
			gate_run_ms: 10_000,
			admit_waits: 1,
			admit_wait_ms: 500,
		},
	]);
	await insert(db, "quota_samples", [
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:05:00",
			limit: 5000,
			used: 1000,
			reset: "2026-11-30 11:00:00",
		},
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:45:00",
			limit: 5000,
			used: 4000,
			reset: "2026-11-30 11:00:00",
		},
	]);
	await insert(db, "quota_requests", [{ person: "a", host, hour, requests: 120, partial: false }]);
	await insert(db, "cache_savings", [{ host, hour, cache: "tasks", hits: 9, misses: 1, saved_ms: 60_000, bytes: 0 }]);
	expect(
		await read(
			`SELECT cpu_utilization, memory_utilization, psi_cpu, gate_queue_ms_per_run, cache_hits, cache_saved_ms, core_headroom, graphql_headroom, github_requests FROM v_host_health WHERE host = '${host}'`,
		),
	).toEqual([
		{
			cpu_utilization: 0.5,
			memory_utilization: 0.25,
			psi_cpu: 0.1,
			gate_queue_ms_per_run: 500,
			cache_hits: 9,
			cache_saved_ms: 60000,
			core_headroom: 0.2,
			graphql_headroom: null,
			github_requests: 120,
		},
	]);
});

const post = (sql: string, { token = TOKEN, format }: { token?: string | null; format?: string } = {}) =>
	fetch(`${origin}/api/query${format === undefined ? "" : `?format=${format}`}`, {
		method: "POST",
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		body: sql,
	});

const SQL = "SELECT session, cost FROM v_sessions WHERE repository = 'query/sessions' ORDER BY session";

test("answers a token holder's query in each format", async () => {
	const tsv = await post(SQL);
	expect(tsv.status).toBe(200);
	expect(await tsv.text()).toBe("session\tcost\nquery-a\t1.5\nquery-b\t2\n");
	const json = await post(SQL, { format: "json" });
	expect(await json.text()).toBe('{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n');
	const markdown = await (await post(SQL, { format: "markdown" })).text();
	expect(markdown).toContain("| session | cost |");
	expect(markdown).toContain("| query-a | 1.5 |");
});

test("refuses a missing or wrong token, other methods, unknown formats, and empty or oversized SQL", async () => {
	expect((await post(SQL, { token: null })).status).toBe(401);
	expect((await post(SQL, { token: "wrong" })).status).toBe(401);
	expect((await post(SQL, { token: "ingest-token" })).status).toBe(401);
	expect((await fetch(`${origin}/api/query`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
	expect((await post(SQL, { format: "csv" })).status).toBe(400);
	expect((await post("  ")).status).toBe(400);
	expect((await post(`SELECT '${"x".repeat(QUERY_LIMIT)}'`)).status).toBe(413);
	expect((await fetch(`${origin}/elsewhere`)).status).toBe(404);
});

test("answers a query ClickHouse refuses with 400 and its reason, and an unreachable ClickHouse with 502", async () => {
	const bad = await post("SELECT nope FROM v_sessions");
	expect(bad.status).toBe(400);
	expect(await bad.text()).toContain("UNKNOWN_IDENTIFIER");
	const write = await post("INSERT INTO sessions (harness, session) VALUES ('x', 'y')");
	expect(write.status).toBe(400);
	expect(await write.text()).toMatch(/READONLY|ACCESS_DENIED/);
	const response = await handleQuery(
		new Request("http://server/api/query", {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: "SELECT 1",
		}),
		{
			readonly: { url: "http://127.0.0.1:1", user: READONLY_USER, password: PASSWORD, database: DATABASE },
			tokens: tokenDigests(digest(TOKEN)),
		},
	);
	expect(response.status).toBe(502);
});

test("quest query runs SQL and --schema through the server", async () => {
	const env = { QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	expect(await query(SQL, "json", { env, fetch })).toBe(
		'{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n',
	);
	const schema = (await query(SCHEMA_SQL, "json", { env, fetch }))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { table: string; column: string; table_comment: string; comment: string });
	// Views first, each table described on its first column, and the migration log left out.
	expect(schema[0]!.table.startsWith("v_")).toBe(true);
	expect(schema.some((row) => row.table === "schema_migrations")).toBe(false);
	const tables = new Set(schema.map((row) => row.table));
	for (const view of [
		"v_quests",
		"v_milestones",
		"v_burndown",
		"v_open_prs",
		"v_pr_cost",
		"v_model_cells",
		"v_review_scores",
		"v_escaped_bugs",
		"v_host_health",
	])
		expect(tables.has(view)).toBe(true);
	expect(schema.find((row) => row.table === "v_pr_cost")!.table_comment).toContain("## Caused by");
	expect(schema.find((row) => row.table === "v_breakages" && row.column === "repository")!.table_comment).toContain(
		"Escaped bugs",
	);
	expect(schema.find((row) => row.table === "sessions" && row.column === "pulls")!.comment).toContain("cost counts");
	await expect(query("SELECT nope", "tsv", { env, fetch })).rejects.toThrow(/answered HTTP 400: .*UNKNOWN_IDENTIFIER/);
	await expect(query(SQL, "tsv", { env: { ...env, QUEST_QUERY_TOKEN: "wrong" }, fetch })).rejects.toThrow(
		/answered HTTP 401/,
	);
});

test("the quest binary prints a query's result from stdin", async () => {
	const root = join(import.meta.dir, "../..");
	// One relative literal, so `workspace = "js"` follows the CLI's imports into this package's digest.
	const bin = join(import.meta.dir, "../../packages/cli/src/bin.ts");
	const child = Bun.spawn(
		[process.execPath, `--config=${join(root, "bunfig.toml")}`, "--no-env-file", bin, "query", "-", "--format", "json"],
		{
			cwd: tmpdir(),
			env: { ...process.env, QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN },
			stdin: new Blob([SQL]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, status] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ stdout, stderr, status }).toEqual({
		stdout: '{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n',
		stderr: "",
		status: 0,
	});
});

test("ui_pr_lifecycle splits each PR's wall clock into observed stages and overlapping waits up to its trusted landing, unobserved ones null", async () => {
	const repository = "lifecycle/a";
	await admit(db, repository);
	const now = Date.now();
	const HOUR = 60 * 60 * 1000;
	const at = (ms: number) => iso(now - ms);
	const wait = (kind: string, start: number, ms: number) => ({
		kind,
		start: at(start),
		end: at(start - ms),
		until: null,
	});
	const measured = (byKind: Record<string, number>) => ({
		active_ms: null,
		wait_ms: Object.values(byKind).reduce((sum, ms) => sum + ms, 0),
		unknown_ms: 0,
		cpu_ms: null,
		waits_by_kind_ms: byKind,
	});
	await insert(db, "sessions", [
		session({ repository, session: "life-impl", pulls: [1], start: at(11 * DAY), end: at(10 * DAY - HOUR) }),
		session({
			repository,
			harness: "codex",
			session: "life-rev1",
			role: "reviewing",
			pulls: [1],
			start: at(9 * DAY),
			end: at(9 * DAY - HOUR),
		}),
		session({
			repository,
			harness: "codex",
			session: "life-rev2",
			role: "reviewing",
			pulls: [1],
			start: at(8 * DAY),
			end: at(8 * DAY - 2 * HOUR),
		}),
		session({
			repository,
			session: "life-iter",
			role: "iterating",
			pulls: [1],
			start: at(8 * DAY - 3 * HOUR),
			end: at(8 * DAY - 4 * HOUR),
			waits: [wait("person", 8 * DAY - 3 * HOUR, 30 * 60_000), wait("merge-queue", 3 * DAY, 10 * 60_000)],
			timing: measured({ person: 30 * 60_000, "merge-queue": 10 * 60_000 }),
		}),
		// A sub-agent of the iterating session runs within its time.
		session({
			repository,
			session: "life-iter-sub",
			parent: "life-iter",
			role: "iterating",
			pulls: [1],
			start: at(8 * DAY - 3 * HOUR),
			end: at(8 * DAY - 3 * HOUR - 30 * 60_000),
		}),
		// Its sender could not read its waits, so PR 3's waits are unknown, not zero.
		session({ repository, session: "life-unread", pulls: [3], start: at(7 * DAY), end: at(7 * DAY - HOUR) }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, harness: "codex", session: "life-rev1" }),
		round({ repository, number: 1, harness: "codex", session: "life-rev2", seat: "second" }),
	]);
	const decision = (ordinal: number, answer_ms: number, answered = 5 * DAY, dialog_id: string | null = null) => ({
		repository,
		number: 1,
		harness: "claude",
		session: "life-iter",
		surfaced: true,
		ordinal,
		at: at(answered),
		title: "Pick one",
		role: "iterating",
		model: "claude-opus-5-5",
		effort: "high",
		category: "scope",
		prompts: 1,
		waiting: 0,
		answer_ms,
		dialog_id,
		rules_version: "quest 1.0.0",
	});
	await insert(db, "decisions", [
		decision(1, 10 * 60_000),
		decision(2, 5 * 60_000),
		// Three questions batched into one prompt wait one minute together, not three.
		decision(4, 60_000, 5 * DAY, "batch"),
		decision(5, 60_000, 5 * DAY, "batch"),
		decision(6, 60_000, 5 * DAY, "batch"),
		// Answered after PR 1 merged: no part of its lifecycle.
		decision(3, 20 * 60_000, DAY),
	]);
	const queued = (state: string, ms: number, number = 1) => ({
		repository,
		repository_id: repositoryId(repository),
		base: "main",
		number,
		candidate: sha(1),
		state,
		at: at(ms),
		duration_ms: null,
		reason: null,
		host: "build",
	});
	await insert(db, "queue_events", [
		// A first attempt dropped and requeued in the same poll: queue time starts with the attempt that landed.
		queued("queued", 9 * DAY),
		queued("dropped", 3 * DAY),
		queued("queued", 3 * DAY),
		queued("testing", 3 * DAY - HOUR),
		queued("landed", 2 * DAY),
		// A raw landing event for a PR GitHub still has open: no trusted landing, so no merge.
		queued("queued", 2 * DAY, 4),
		queued("landed", DAY, 4),
	]);
	// A review event alone marks when review began, not how long it ran.
	await insert(db, "pull_events", [
		{
			delivery: "life-review",
			repository,
			number: 3,
			event: "pull_request_review",
			action: "submitted",
			actor: "copilot",
			head_sha: sha(3),
			review_state: "commented",
			at: at(5 * DAY),
		},
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", opened_at: at(10 * DAY), merged_at: at(2 * DAY) }),
		// Open, its only review a run the R2 backfill imported a century back, with no reviewer session or event.
		pull({ repository, number: 2, opened_at: at(DAY) }),
		// Merged without the merge queue.
		pull({ repository, number: 3, state: "merged", opened_at: at(6 * DAY), merged_at: at(4 * DAY) }),
		pull({ repository, number: 4, opened_at: at(3 * DAY) }),
	]);
	await insert(db, "review_runs", [
		{ ...reviewRun({ repository, number: 2, head: sha(2) }), ingested_at: "1926-12-01T00:00:00Z" },
	]);
	expect(
		await read(`SELECT number, claim_ms, implement_ms, review_ms, post_review_ms, queue_ms, total_ms, iterate_ms,
			decision_wait_ms, person_wait_ms, queue_wait_ms, toBool(review_started_at IS NULL) AS unreviewed,
			toBool(merged_at IS NULL) AS unmerged FROM ui_pr_lifecycle WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{
			number: 1,
			claim_ms: DAY,
			implement_ms: DAY,
			review_ms: DAY + 2 * HOUR,
			post_review_ms: 5 * DAY - 2 * HOUR,
			queue_ms: DAY,
			total_ms: 9 * DAY,
			iterate_ms: HOUR,
			decision_wait_ms: 16 * 60_000,
			person_wait_ms: 30 * 60_000,
			queue_wait_ms: 10 * 60_000,
			unreviewed: false,
			unmerged: false,
		},
		{
			number: 2,
			claim_ms: null,
			implement_ms: null,
			review_ms: null,
			post_review_ms: null,
			queue_ms: null,
			total_ms: null,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: null,
			unreviewed: true,
			unmerged: true,
		},
		{
			number: 3,
			claim_ms: DAY,
			implement_ms: DAY,
			review_ms: null,
			post_review_ms: DAY,
			queue_ms: null,
			total_ms: 3 * DAY,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: null,
			unreviewed: false,
			unmerged: false,
		},
		{
			number: 4,
			claim_ms: null,
			implement_ms: null,
			review_ms: null,
			post_review_ms: null,
			queue_ms: null,
			total_ms: null,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: null,
			unreviewed: true,
			unmerged: true,
		},
	]);
});

const dispute = (roundId: string, path: string, ruling: Partial<PostedRuling>, finding = 1) => ({
	roundId,
	finding,
	path,
	start: 1,
	end: 1,
	title: `Bug in ${path}`,
	body: "It breaks.",
	writer: null,
	peer: { harness: "claude", model: "peer-model", effort: "high", session: "peer", refutation: "It holds." },
	ruling: {
		harness: "claude",
		model: "tiebreak-model",
		effort: "high",
		session: "tiebreak",
		verdict: "dismiss",
		irreversible: false,
		reason: "The peer is right.",
		...ruling,
	},
});

test("ui_tiebreaker_escapes joins only closed dismissals to later escapes in the same PR across a rename, with 7-day maturity", async () => {
	const id = repositoryId("tie/new");
	const now = Date.now();
	await insert(db, "repository_names", [
		{ repository_id: id, name: "tie/old", at: "2000-01-01T00:00:00Z", source: "seed" },
		{ repository_id: id, name: "tie/new", at: iso(now - 30 * DAY), source: "repository.renamed" },
	]);
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: true, at: "2000-01-01T00:00:00Z" },
	]);
	// PR 1's run and round were posted under the old name before writers sent IDs.
	const old = { repository: "tie/old", repository_id: 0, named_at: iso(now - 40 * DAY) };
	await insert(db, "review_rounds", [
		round({ ...old, number: 1, harness: "codex", session: "tie-a", model: "raiser", seat: "pick" }),
		round({
			repository: "tie/new",
			number: 2,
			harness: "codex",
			session: "tie-b",
			model: "raiser",
			seat: "second",
		}),
		round({ repository: "tie/new", number: 3, harness: "codex", session: "tie-c", model: "raiser", seat: "pick" }),
		round({ repository: "tie/new", number: 4, harness: "codex", session: "tie-d", model: "raiser", seat: "pick" }),
		round({ repository: "tie/new", number: 5, harness: "codex", session: "tie-e", model: "raiser", seat: "pick" }),
	]);
	await insert(db, "review_runs", [
		reviewRun({
			...old,
			number: 1,
			head: sha(1),
			disputes: JSON.stringify([
				// The reversible medium finding closed. The reversible high one went back to the maintainer.
				dispute("codex:tie-a:1", "src/a.ts", { closed: true }),
				dispute("codex:tie-a:1", "src/high.ts", { closed: false }, 2),
			]),
		}),
		reviewRun({
			repository: "tie/new",
			number: 2,
			head: sha(2),
			disputes: JSON.stringify([dispute("codex:tie-b:1", "src/b.ts", { closed: true })]),
		}),
		// Upheld findings are no dismissal.
		reviewRun({
			repository: "tie/new",
			number: 3,
			head: sha(3),
			disputes: JSON.stringify([dispute("codex:tie-c:1", "src/c.ts", { verdict: "uphold", closed: false })]),
		}),
		// No bug was ever found in PR 4.
		reviewRun({
			repository: "tie/new",
			number: 4,
			head: sha(4),
			disputes: JSON.stringify([
				dispute("codex:tie-d:1", "src/d.ts", { closed: true }),
				dispute("codex:tie-d:1", "src/unknown.ts", {}, 2),
			]),
		}),
		// An irreversible finding stays the maintainer's to close, whatever the tiebreaker rules.
		reviewRun({
			repository: "tie/new",
			number: 5,
			head: sha(5),
			disputes: JSON.stringify([dispute("codex:tie-e:1", "src/e.ts", { irreversible: true, closed: false })]),
		}),
	]);
	await insert(db, "pulls", [
		pull({ repository: "tie/new", number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 3, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 4, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository: "tie/new", number: 5, state: "merged", merged_at: iso(now - 20 * DAY) }),
	]);
	await insert(db, "breakage_reports", [
		// Within 7 days of PR 1's landing.
		breakage({
			repository: "tie/new",
			fix_repository: "tie/new",
			culprit: 1,
			fix: 10,
			found: "check",
			at: iso(now - 15 * DAY),
		}),
		// After PR 2's 7-day window: a candidate, but no 7-day escape.
		breakage({
			repository: "tie/new",
			fix_repository: "tie/new",
			culprit: 2,
			fix: 11,
			found: "person",
			at: iso(now - 5 * DAY),
		}),
		// Before PR 2 landed: no escape at all.
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 2, fix: 12, at: iso(now - 25 * DAY) }),
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 3, fix: 13, at: iso(now - 15 * DAY) }),
		breakage({ repository: "tie/new", fix_repository: "tie/new", culprit: 5, fix: 15, at: iso(now - 15 * DAY) }),
	]);
	expect(
		await read(`SELECT repository, number, seat, raising_model, peer_model, tiebreaker_model, path, mature, escaped_7d,
			found, fix_url, toBool(found_at IS NULL) AS clean FROM ui_tiebreaker_escapes WHERE startsWith(repository, 'tie/')
			ORDER BY number, found_at`),
	).toEqual([
		{
			repository: "tie/new",
			number: 1,
			seat: "pick",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/a.ts",
			mature: true,
			escaped_7d: true,
			found: "check",
			fix_url: "https://github.com/tie/new/pull/10",
			clean: false,
		},
		{
			repository: "tie/new",
			number: 2,
			seat: "second",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/b.ts",
			mature: true,
			escaped_7d: false,
			found: "person",
			fix_url: "https://github.com/tie/new/pull/11",
			clean: false,
		},
		{
			repository: "tie/new",
			number: 4,
			seat: "pick",
			raising_model: "raiser",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			path: "src/d.ts",
			mature: true,
			escaped_7d: false,
			found: null,
			fix_url: null,
			clean: true,
		},
	]);
});

/** `hits` of `n` as a percentage and its 95% Wilson interval, computed apart from the view's SQL. */
function wilson(hits: number, n: number) {
	const z = 1.96;
	const p = hits / n;
	const center = p + (z * z) / (2 * n);
	const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	const scale = 100 / (1 + (z * z) / n);
	return { pct: 100 * p, low: (center - spread) * scale, high: (center + spread) * scale };
}

test("v_dispute_rulings settles each dispute once by tiebreaker or attested acceptance, and quest query reports seat win rates", async () => {
	const repository = "rule/a";
	await admit(db, repository);
	const now = Date.now();
	const at = (minutes: number) => iso(now - DAY + minutes * 60_000);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, harness: "codex", session: "rl-a", model: "rule-a", seat: "pick" }),
		round({
			repository,
			number: 2,
			harness: "claude",
			session: "rl-b",
			model: "rule-b",
			seat: "second",
			head: sha(2),
			run: "claude:rl-b:1",
			findings: 3,
			named_at: at(4),
		}),
		round({ repository, number: 3, harness: "codex", session: "rl-c", model: "rule-a", seat: "pick" }),
	]);
	const pr1 = [
		dispute("codex:rl-a:1", "src/up.ts", { verdict: "uphold", closed: false }),
		dispute("codex:rl-a:1", "src/closed.ts", { closed: true }, 2),
	];
	const pr2 = [
		dispute("claude:rl-b:1", "src/high.ts", { closed: false }),
		// Only a writer refuted it, so no tiebreaker ruled.
		{ ...dispute("claude:rl-b:1", "src/writer.ts", {}, 2), peer: null, ruling: null },
		// Handed back, then fixed: the acceptance reposts it with the seat's history but defers only finding 1.
		dispute("claude:rl-b:1", "src/fixed.ts", { closed: false }, 3),
	];
	// An acceptance reposts its head's first round under the same run key, as rows.ts derives it, replacing the run.
	await insert(db, "review_runs", [
		// An earlier head's run still holds the uphold, so its ruling time survives the replacement.
		reviewRun({
			repository,
			number: 1,
			head: sha(11),
			run: "codex:rl-a:1",
			outcome: "findings open",
			disputes: JSON.stringify([pr1[0]]),
			named_at: at(0),
			ingested_at: "1926-01-01T00:00:00Z",
		}),
		reviewRun({
			repository,
			number: 1,
			head: sha(1),
			run: "codex:rl-a:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr1),
			ingested_at: at(1),
		}),
		// The acceptance reposts PR 1's settled disputes, which count once and stay the tiebreaker's.
		reviewRun({
			repository,
			number: 1,
			head: sha(1),
			run: "codex:rl-a:1",
			outcome: "findings accepted",
			review_status: "SC_rl1",
			disputes: JSON.stringify(pr1),
			ingested_at: at(2),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			run: "claude:rl-b:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr2),
			ingested_at: at(3),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			run: "claude:rl-b:1",
			outcome: "findings accepted",
			review_status: "SC_rl2",
			disputes: JSON.stringify(pr2),
			ingested_at: at(4),
		}),
		// Handed back, and never accepted.
		reviewRun({
			repository,
			number: 3,
			head: sha(3),
			outcome: "findings open",
			disputes: JSON.stringify([dispute("codex:rl-c:1", "src/wait.ts", { irreversible: true, closed: false })]),
			ingested_at: at(5),
		}),
	]);
	const id = repositoryId(repository);
	await insert(db, "review_findings", [
		finding({ repository, number: 2, harness: "claude", session: "rl-b", finding: 1 }),
		finding({ repository, number: 2, harness: "claude", session: "rl-b", finding: 3 }),
	]);
	const outcome = (n: number, value: string) => ({
		repository,
		repository_id: id,
		number: 2,
		harness: "claude",
		session: "rl-b",
		named_at: at(4),
		round: 1,
		finding: n,
		outcome: value,
		reason: "",
	});
	await insert(db, "finding_outcomes", [outcome(1, "deferred"), outcome(3, "fixed")]);
	const spent = (model: string, cost: number) => ({
		model,
		effort: "high",
		input: 0,
		cache_write: 0,
		cache_read: 0,
		output: 0,
		cost,
		complete: true,
	});
	await insert(db, "sessions", [
		session({
			repository,
			session: "rl-w1",
			pulls: [1, 2],
			model: "writer-a",
			cost: 6,
			models: [spent("writer-a", 6)],
		}),
		session({
			repository,
			session: "rl-w2",
			role: "iterating",
			pulls: [1],
			model: "writer-b",
			cost: 2,
			models: [spent("writer-b", 2)],
		}),
		// The session's top-level model spent little: most of its cost fell back to another model, which outspends rl-w4.
		session({
			repository,
			session: "rl-w3",
			pulls: [3],
			model: "writer-c",
			cost: 10,
			models: [spent("writer-c", 1), spent("writer-fallback", 9)],
		}),
		session({
			repository,
			session: "rl-w4",
			pulls: [3],
			model: "writer-d",
			cost: 5,
			models: [spent("writer-d", 5)],
		}),
		session({ repository, session: "rl-r", role: "reviewing", pulls: [1], model: "not-a-writer", cost: 50 }),
		session({ repository, session: "rl-x", role: "interactive", pulls: [1], model: "not-a-writer", cost: 50 }),
	]);
	expect(
		await read(`SELECT number, path, ruled_by, sided_with, ruled_at, round_harness, round_session, round_number, seat,
			raising_model, peer_model, tiebreaker_model, tiebreaker_verdict, tiebreaker_closed, irreversible, writer_model
			FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY number, finding`),
	).toEqual([
		{
			number: 1,
			path: "src/up.ts",
			ruled_by: "tiebreaker",
			sided_with: "reviewer",
			ruled_at: at(0).replace("T", " ").replace("Z", ""),
			round_harness: "codex",
			round_session: "rl-a",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "uphold",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 1,
			path: "src/closed.ts",
			ruled_by: "tiebreaker",
			sided_with: "refuter",
			// The acceptance replaced the only run that held it, so its ruling time is unknown, never the epoch.
			ruled_at: null,
			round_harness: "codex",
			round_session: "rl-a",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: true,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 2,
			path: "src/high.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "claude",
			round_session: "rl-b",
			round_number: 1,
			seat: "second",
			raising_model: "rule-b",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 2,
			path: "src/fixed.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "claude",
			round_session: "rl-b",
			round_number: 1,
			seat: "second",
			raising_model: "rule-b",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: false,
			writer_model: "writer-a",
		},
		{
			number: 3,
			path: "src/wait.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_harness: "codex",
			round_session: "rl-c",
			round_number: 1,
			seat: "pick",
			raising_model: "rule-a",
			peer_model: "peer-model",
			tiebreaker_model: "tiebreak-model",
			tiebreaker_verdict: "dismiss",
			tiebreaker_closed: false,
			irreversible: true,
			writer_model: "writer-fallback",
		},
	]);
	// Both views name the same writer from per-model spend.
	expect(
		await read(`SELECT number, model FROM ui_writer_pulls WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, model: "writer-a" },
		{ number: 2, model: "writer-a" },
		{ number: 3, model: "writer-fallback" },
	]);

	const env = { QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	const rates = (
		await query(
			`SELECT seat, raising_model, rulings, reviewer_wins, refuter_wins, tiebreaker_rulings, maintainer_rulings,
				reviewer_win_pct, reviewer_win_low_pct, reviewer_win_high_pct
				FROM v_dispute_win_rates WHERE raising_model IN ('rule-a', 'rule-b') ORDER BY seat`,
			"json",
			{ env, fetch },
		)
	)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, number | string>);
	expect(
		rates.map(({ reviewer_win_pct: _, reviewer_win_low_pct: __, reviewer_win_high_pct: ___, ...counts }) => counts),
	).toEqual([
		{
			seat: "pick",
			raising_model: "rule-a",
			rulings: 2,
			reviewer_wins: 1,
			refuter_wins: 1,
			tiebreaker_rulings: 2,
			maintainer_rulings: 0,
		},
	]);
	for (const [row, expected] of [[rates[0]!, wilson(1, 2)]] as const) {
		expect(row.reviewer_win_pct as number).toBeCloseTo(expected.pct, 6);
		expect(row.reviewer_win_low_pct as number).toBeCloseTo(expected.low, 6);
		expect(row.reviewer_win_high_pct as number).toBeCloseTo(expected.high, 6);
	}
	expect(rates[0]!.reviewer_win_low_pct as number).toBeCloseTo(9.45, 2);
});

test("v_dispute_rulings follows an upheld finding into the rounds that carried it, and counts only acceptances that stored their status", async () => {
	const repository = "rule/c";
	await admit(db, repository);
	const id = repositoryId(repository);
	const now = Date.now();
	const at = (minutes: number) => iso(now - DAY + minutes * 60_000);
	const former = "rule/former";
	const seat = { repository, harness: "codex", model: "rule-c", seat: "pick" };
	await insert(db, "review_rounds", [
		round({
			...seat,
			repository: former,
			repository_id: id,
			number: 1,
			session: "rc-a",
			round: 1,
		}),
		round({ ...seat, number: 1, session: "rc-a", round: 2 }),
		round({ ...seat, number: 1, session: "rc-a", round: 3 }),
		round({ ...seat, number: 2, session: "rc-b", round: 1 }),
	]);
	const pr1 = [
		// Carried into round 2 as its finding 2, then into round 3 as its finding 1, which the acceptance defers.
		dispute("codex:rc-a:1", "src/carried.ts", { verdict: "uphold", closed: false }),
		// Dropped by a later round, so nothing carried it to the acceptance.
		dispute("codex:rc-a:1", "src/dropped.ts", { verdict: "uphold", irreversible: true, closed: false }, 2),
	];
	const pr2 = [dispute("codex:rc-b:1", "src/unattested.ts", { closed: false })];
	await insert(db, "review_runs", [
		reviewRun({
			repository: former,
			repository_id: id,
			number: 1,
			head: sha(1),
			run: "codex:rc-a:1",
			outcome: "findings open",
			disputes: JSON.stringify(pr1),
			ingested_at: at(0),
		}),
		reviewRun({
			repository,
			number: 2,
			head: sha(2),
			outcome: "findings open",
			disputes: JSON.stringify(pr2),
			ingested_at: at(3),
		}),
		// A replacement PR reposts the same dispute.
		reviewRun({
			repository,
			number: 3,
			head: sha(3),
			run: "codex:rc-b:1",
			outcome: "findings accepted",
			disputes: JSON.stringify(pr2),
			ingested_at: at(4),
		}),
	]);
	const key = (number: number, session: string, round: number, finding: number) => ({
		repository,
		number,
		harness: "codex",
		session,
		round,
		finding,
	});
	// The moved acceptance stores only the latest round, with the status on its carry.
	const accepted = (number: number, session: string, round: number) => ({
		repository,
		number,
		head: sha(number),
		base: { ref: "main", sha: sha(0) },
		outcome: "findings accepted" as const,
		rounds: [
			{
				harness: "codex" as const,
				session,
				round,
				model: "rule-c",
				effort: "high" as const,
				seat: "pick" as const,
				score: 6,
				rationale: "open",
				findings: [
					{
						path: "a",
						start: null,
						end: null,
						title: "a",
						severity: "high" as const,
						body: "b",
					},
				],
			},
		],
	});
	const moved = accepted(1, "rc-a", 3);
	const uploads = [
		reviews(
			{
				runs: [
					moved,
					{
						...moved,
						head: sha(4),
						rounds: [],
						carried: { from: moved.head, reason: "same diff" },
						status: "SC_moved",
					},
				],
				outcomes: [{ ...key(1, "rc-a", 3, 1), outcome: "deferred", reason: "ok" }],
			},
			{ person: "dev", host: "test", githubId: 1 },
			at(5),
			{ repositories: { [repository]: id } },
		),
		reviews(
			{
				runs: [{ ...accepted(2, "another", 1), status: "SC_other" }, accepted(2, "rc-b", 1)],
				outcomes: [{ ...key(2, "rc-b", 1, 1), outcome: "deferred", reason: "ok" }],
			},
			{ person: "dev", host: "test", githubId: 1 },
			at(5),
			{ repositories: { [repository]: id } },
		),
	];
	for (const upload of uploads)
		for (const [table, values] of Object.entries(upload))
			if (values.length)
				await insert(
					db,
					table,
					values.map((row) => ({ ...row, ingested_at: "1926-01-02T00:00:00Z" })),
				);
	await insert(db, "finding_outcomes", [
		{
			...key(1, "rc-a", 3, 1),
			repository_id: id,
			named_at: at(6),
			outcome: "fixed",
			reason: "fixed later",
		},
	]);
	await exec(db, "OPTIMIZE TABLE finding_outcomes FINAL");
	await insert(db, "finding_supersessions", [
		{
			...key(1, "rc-a", 1, 1),
			repository: former,
			reason: "",
			carried_round: "codex:rc-a:2",
			carried_finding: 2,
		},
		{
			...key(1, "rc-a", 2, 2),
			reason: "",
			carried_round: "codex:rc-a:3",
			carried_finding: 1,
		},
		{
			...key(1, "rc-a", 1, 2),
			repository: former,
			reason: "A new review session dropped this finding.",
			carried_round: null,
			carried_finding: null,
		},
	]);
	const time = (minutes: number) => at(minutes).replace("T", " ").replace("Z", "");
	expect(
		await read(`SELECT number, path, ruled_by, sided_with, ruled_at, round_number, seat
			FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY number, finding`),
	).toEqual([
		{
			number: 1,
			path: "src/carried.ts",
			ruled_by: "maintainer",
			sided_with: "refuter",
			ruled_at: time(5),
			round_number: 1,
			seat: "pick",
		},
		{
			number: 1,
			path: "src/dropped.ts",
			ruled_by: "tiebreaker",
			sided_with: "reviewer",
			ruled_at: time(0),
			round_number: 1,
			seat: "pick",
		},
		{
			number: 2,
			path: "src/unattested.ts",
			ruled_by: "handed-back",
			sided_with: null,
			ruled_at: null,
			round_number: 1,
			seat: "pick",
		},
	]);
	// A fresh uphold in the middle of the same chain takes the single acceptance.
	await insert(db, "review_findings", [finding({ ...key(1, "rc-a", 2, 2), severity: "high" })]);
	await insert(db, "review_runs", [
		reviewRun({
			repository,
			number: 1,
			run: "codex:rc-a:2",
			outcome: "findings open",
			disputes: JSON.stringify([dispute("codex:rc-a:2", "src/carried.ts", { verdict: "uphold", closed: false }, 2)]),
			ingested_at: at(2),
		}),
	]);
	expect(
		await read(`SELECT round_number, ruled_by, sided_with, ruled_at FROM v_dispute_rulings
		WHERE repository = '${repository}' AND path = 'src/carried.ts' ORDER BY round_number`),
	).toEqual([
		{ round_number: 1, ruled_by: "superseded", sided_with: null, ruled_at: null },
		{ round_number: 2, ruled_by: "maintainer", sided_with: "refuter", ruled_at: time(5) },
	]);
	expect(
		await read(
			"SELECT rulings, reviewer_wins, maintainer_rulings FROM v_dispute_win_rates WHERE raising_model = 'rule-c'",
		),
	).toEqual([{ rulings: 2, reviewer_wins: 1, maintainer_rulings: 1 }]);
});

test("v_dispute_rulings counts only the last dispute even without a deferral", async () => {
	const repository = "rule/repeated";
	await admit(db, repository);
	const seat = { repository, number: 1, harness: "codex", session: "repeated", model: "repeated", seat: "pick" };
	await insert(
		db,
		"review_rounds",
		[1, 2, 3].map((n) => round({ ...seat, round: n, findings: 2 })),
	);
	const uphold = { verdict: "uphold", closed: false } as const;
	await insert(
		db,
		"review_runs",
		[1, 3].map((n) => {
			const run = `codex:repeated:${n}`;
			return reviewRun({
				repository,
				number: 1,
				run,
				head: sha(n),
				outcome: "findings open",
				disputes: JSON.stringify([
					dispute(run, "a", uphold),
					dispute(run, "b", n === 1 ? uphold : { closed: true }, 2),
				]),
			});
		}),
	);
	await insert(
		db,
		"finding_supersessions",
		[1, 2].flatMap((round) =>
			[1, 2].map((finding) => ({
				repository,
				number: 1,
				harness: seat.harness,
				session: seat.session,
				round,
				finding,
				reason: "",
				carried_round: `codex:repeated:${round + 1}`,
				carried_finding: finding,
			})),
		),
	);
	expect(
		await read(`SELECT round_number, finding, ruled_by, sided_with, isNull(ruled_at) AS no_time
		FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY round_number, finding`),
	).toEqual([
		{ round_number: 1, finding: 1, ruled_by: "superseded", sided_with: null, no_time: 1 },
		{ round_number: 1, finding: 2, ruled_by: "superseded", sided_with: null, no_time: 1 },
		{ round_number: 3, finding: 1, ruled_by: "tiebreaker", sided_with: "reviewer", no_time: 0 },
		{ round_number: 3, finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", no_time: 0 },
	]);
	expect(
		await read("SELECT rulings, reviewer_wins, refuter_wins FROM v_dispute_win_rates WHERE raising_model = 'repeated'"),
	).toEqual([{ rulings: 2, reviewer_wins: 1, refuter_wins: 1 }]);
});

test("advisor-accepted runs preserve review_order and report ruled_by = advisor separately from maintainer", async () => {
	const repository = "rule/advisor";
	await admit(db, repository);
	const repoId = repositoryId(repository);
	const sender = { person: "dev", host: "test", githubId: 42 };
	const advisorUpload = (status: string, namedAt: string) =>
		reviews(
			parseReviews({
				repositoryId: repoId,
				runs: [
					{
						repository,
						number: 1,
						head: sha(1),
						base: { ref: "main", sha: sha(0) },
						outcome: "findings accepted",
						acceptedBy: "advisor",
						order: 777,
						status,
						rounds: [
							{
								harness: "codex",
								model: "adv-model",
								effort: "high",
								seat: "pick",
								session: "adv-s1",
								round: 1,
								score: 7,
								rationale: "Minor issue.",
								findings: [
									{
										path: "src/a.ts",
										start: 1,
										end: 1,
										severity: "medium",
										title: "Minor issue",
										body: "Details.",
									},
									{
										path: "src/a.ts",
										start: 5,
										end: 5,
										severity: "medium",
										title: "False alarm",
										body: "Details.",
									},
								],
								notes: [],
							},
						],
						disputes: [
							{
								roundId: "codex:adv-s1:1",
								finding: 1,
								path: "src/a.ts",
								start: 1,
								end: 1,
								title: "Minor issue",
								body: "Details.",
								writer: null,
								peer: {
									harness: "claude",
									model: "claude-opus-5-5",
									effort: "high",
									session: "adv-p1",
									refutation: "Benign.",
								},
								ruling: {
									harness: "agy",
									model: "gemini-4-neon",
									effort: "high",
									session: "adv-t1",
									verdict: "uphold",
									irreversible: false,
									closed: false,
									reason: "Real but worth deferring.",
								},
							},
							{
								roundId: "codex:adv-s1:1",
								finding: 2,
								path: "src/a.ts",
								start: 5,
								end: 5,
								title: "False alarm",
								body: "Details.",
								writer: null,
								peer: {
									harness: "claude",
									model: "claude-opus-5-5",
									effort: "high",
									session: "adv-p1",
									refutation: "Not reachable.",
								},
								ruling: {
									harness: "agy",
									model: "gemini-4-neon",
									effort: "high",
									session: "adv-t1",
									verdict: "dismiss",
									irreversible: false,
									closed: true,
									reason: "Refutation holds.",
								},
							},
						],
					},
				],
				outcomes: [
					{
						repository,
						number: 1,
						harness: "codex",
						session: "adv-s1",
						round: 1,
						finding: 1,
						outcome: "deferred",
						reason: "Advisor (Accept): benign trade-off.",
					},
					{
						repository,
						number: 1,
						harness: "codex",
						session: "adv-s1",
						round: 1,
						finding: 2,
						outcome: "refuted",
						reason: "Refutation holds.",
					},
				],
			}),
			sender,
			namedAt,
			{ repositories: { [repository]: repoId }, writers: new Set([repoId]) },
		);
	const uploaded = advisorUpload("SC_advisor", "2026-12-16 00:00:00.000");
	for (const [table, list] of Object.entries(uploaded)) if (list.length > 0) await insert(db, table, list);
	expect(await read(`SELECT review_order FROM review_round_orders FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
	expect(await read(`SELECT review_order FROM verified_review_runs FINAL WHERE repository = '${repository}'`)).toEqual([
		{ review_order: 777 },
	]);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY finding`,
		),
	).toEqual([
		{ finding: 1, ruled_by: "advisor", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
		{ finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
	]);
	// Replaying the same advisor-accepted head later replaces `review_runs.named_at`, but `ruled_at` stays at the first ruling time.
	const replayed = advisorUpload("SC_advisor_replay", "2026-12-16 01:30:00.000");
	for (const [table, list] of Object.entries(replayed)) if (list.length > 0) await insert(db, table, list);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' ORDER BY finding`,
		),
	).toEqual([
		{ finding: 1, ruled_by: "advisor", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
		{ finding: 2, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: "2026-12-16 00:00:00.000" },
	]);
	expect(
		await read(
			"SELECT rulings, refuter_wins, tiebreaker_rulings, maintainer_rulings, advisor_rulings FROM v_dispute_win_rates WHERE raising_model = 'adv-model'",
		),
	).toEqual([{ rulings: 2, refuter_wins: 2, tiebreaker_rulings: 1, maintainer_rulings: 0, advisor_rulings: 1 }]);
	// Advisor-accepted PRs must not be marked as manual `--accept` exclusions in v_merge_outcomes.
	await insert(db, "pulls", [
		pull({
			repository,
			repository_id: repoId,
			number: 1,
			head_ref: "feature",
			state: "merged",
			merged_at: "2026-12-16 01:00:00.000",
			head_sha: sha(1),
		}),
	]);
	expect(await read(`SELECT reasons FROM v_merge_outcomes WHERE repository = '${repository}' AND number = 1`)).toEqual([
		{ reasons: [] },
	]);
	// A maintainer `--accept`-only upload still omits `tiebroken_at` so replays do not invent a tiebreak timestamp.
	const manualAccept = reviews(
		parseReviews({
			repositoryId: repoId,
			runs: [
				{
					repository,
					number: 2,
					head: sha(2),
					base: { ref: "main", sha: sha(0) },
					outcome: "findings accepted",
					acceptedBy: "maintainer",
					status: "SC_manual",
					rounds: [
						{
							harness: "codex",
							model: "adv-model",
							effort: "high",
							seat: "pick",
							session: "man-s1",
							round: 1,
							score: 7,
							rationale: "False alarm.",
							findings: [
								{
									path: "src/b.ts",
									start: 1,
									end: 1,
									severity: "medium",
									title: "Dismissed before manual accept",
									body: "Details.",
								},
							],
							notes: [],
						},
					],
					disputes: [
						{
							roundId: "codex:man-s1:1",
							finding: 1,
							path: "src/b.ts",
							start: 1,
							end: 1,
							title: "Dismissed before manual accept",
							body: "Details.",
							writer: null,
							peer: {
								harness: "claude",
								model: "claude-opus-5-5",
								effort: "high",
								session: "man-p1",
								refutation: "Not reachable.",
							},
							ruling: {
								harness: "agy",
								model: "gemini-4-neon",
								effort: "high",
								session: "man-t1",
								verdict: "dismiss",
								irreversible: false,
								closed: true,
								reason: "Refutation holds.",
							},
						},
					],
				},
			],
			outcomes: [],
		}),
		sender,
		"2026-12-16 02:00:00.000",
		{ repositories: { [repository]: repoId }, writers: new Set([repoId]) },
	);
	for (const [table, list] of Object.entries(manualAccept)) if (list.length > 0) await insert(db, table, list);
	expect(
		await read(
			`SELECT finding, ruled_by, sided_with, ruled_at FROM v_dispute_rulings WHERE repository = '${repository}' AND number = 2`,
		),
	).toEqual([{ finding: 1, ruled_by: "tiebreaker", sided_with: "refuter", ruled_at: null }]);
});

test("ui_rules_deltas counts each repository's merges, escapes, reviews, and spend by Quest build, blank and missing ones as unknown", async () => {
	const repository = "rules/a";
	await admit(db, repository);
	const now = Date.now();
	await insert(db, "sessions", [
		session({ repository, session: "rv-1", pulls: [1], cost: 2, rules_version: "quest 9.0.0" }),
		session({ repository, session: "rv-2", pulls: [2], cost: 4, rules_version: "quest 9.0.0" }),
		// A later iteration under the next build moves PR 2's landing to it.
		session({
			repository,
			session: "rv-3",
			role: "iterating",
			pulls: [2],
			cost: 1,
			complete: false,
			rules_version: "quest 9.1.0",
			start: iso(now - DAY / 2),
			end: iso(now - DAY / 2 + 1000),
		}),
		session({ repository, session: "rv-4", pulls: [3], cost: 3, rules_version: "unknown" }),
		// One incomplete session on two PRs is one incomplete session.
		session({
			repository,
			session: "rv-5",
			role: "reviewing",
			pulls: [1, 3],
			complete: false,
			rules_version: "quest 9.1.0",
		}),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 3, state: "merged", merged_at: iso(now - DAY) }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, fix_repository: repository, culprit: 1, fix: 9, at: iso(now - 18 * DAY) }),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(1), rules_version: "quest 9.0.0" }),
		reviewRun({ repository, number: 2, head: sha(2), rules_version: null }),
		reviewRun({ repository, number: 3, head: sha(3), rules_version: "" }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, head: sha(1), session: "rv-r1", round: 1, findings: 2 }),
		round({ repository, number: 1, head: sha(1), session: "rv-r1", round: 2, findings: 0 }),
		round({ repository, number: 1, head: sha(1), session: "rv-s", round: 1, seat: "shadow", findings: 1 }),
		round({ repository, number: 2, head: sha(2), session: "rv-r2", round: 1, findings: 1 }),
	]);
	const finding = (number: number, session: string, n: number) => ({
		repository,
		number,
		harness: "codex",
		session,
		round: 1,
		note: false,
		finding: n,
		path: "src/a.ts",
		line_start: null,
		line_end: null,
		severity: "medium",
		title: "A bug",
		body: null,
	});
	await insert(db, "review_findings", [finding(1, "rv-r1", 1), finding(1, "rv-r1", 2), finding(2, "rv-r2", 1)]);
	const outcome = (number: number, session: string, n: number, value: string, posted = repository) => ({
		repository: posted,
		repository_id: repositoryId(repository),
		number,
		harness: "codex",
		session,
		round: 1,
		finding: n,
		outcome: value,
		reason: "",
	});
	await insert(db, "finding_outcomes", [
		outcome(1, "rv-r1", 1, "fixed"),
		outcome(1, "rv-r1", 2, "refuted"),
		// Posted under a name the repository no longer goes by, carrying its ID.
		outcome(2, "rv-r2", 1, "refuted", "rules/old"),
	]);
	expect(
		await read(`SELECT repository, rules_version, merged_prs, mature_prs, escaped_prs, reviewed_prs, rounds, settled, refuted,
			spent_prs, spend_usd, incomplete_sessions FROM ui_rules_deltas WHERE repository = '${repository}' ORDER BY rules_version`),
	).toEqual([
		{
			repository,
			rules_version: "quest 9.0.0",
			merged_prs: 1,
			mature_prs: 1,
			escaped_prs: 1,
			reviewed_prs: 1,
			rounds: 2,
			settled: 2,
			refuted: 1,
			spent_prs: 2,
			spend_usd: 6,
			incomplete_sessions: 0,
		},
		{
			repository,
			rules_version: "quest 9.1.0",
			merged_prs: 1,
			mature_prs: 1,
			escaped_prs: 0,
			reviewed_prs: 0,
			rounds: 0,
			settled: 0,
			refuted: 0,
			spent_prs: 3,
			spend_usd: 1,
			incomplete_sessions: 2,
		},
		{
			repository,
			rules_version: "unknown",
			merged_prs: 1,
			mature_prs: 0,
			escaped_prs: 0,
			reviewed_prs: 2,
			rounds: 1,
			settled: 1,
			refuted: 1,
			spent_prs: 1,
			spend_usd: 3,
			incomplete_sessions: 0,
		},
	]);
});

test("v_landed matches queue-closed PRs whose head moved to the landed commit or closed with the landing", async () => {
	const repository = "landed/closed-squash";
	const id = repositoryId(repository);
	const landedAt = Date.now() - 2 * DAY;
	await insert(db, "pulls", [
		// PR 1: queue pushed the landed squash commit (sha 101) onto the branch before closing it; commit is recorded.
		pull({
			repository,
			number: 1,
			state: "closed",
			head_ref: "quest/m0/landed-by-commit",
			head_sha: sha(101),
			head_repository: repository,
			head_repository_id: id,
			default_branch: "main",
			closed_at: iso(landedAt + 600_000),
		}),
		// PR 2: legacy row without commit, closed within two minutes of the trusted landing event.
		pull({
			repository,
			number: 2,
			state: "closed",
			head_ref: "quest/m0/landed-by-window",
			head_sha: sha(202),
			head_repository: repository,
			head_repository_id: id,
			default_branch: "main",
			closed_at: iso(landedAt - 8_000),
		}),
		// PR 3: legacy row without commit, closed long after the landing with a different head — excluded as unmerged.
		pull({ repository, number: 3, state: "closed", head_sha: sha(303), closed_at: iso(landedAt + DAY) }),
		// PR 4: commit recorded, but PR head moved past both candidate and commit — excluded as unmerged.
		pull({ repository, number: 4, state: "closed", head_sha: sha(404), closed_at: iso(landedAt + 5_000) }),
	]);
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: id,
			head_ref: "quest/m0/landed-by-commit",
			head_sha: sha(101),
			deleted: false,
			observed_at: iso(landedAt),
		},
		{
			repository,
			repository_id: id,
			head_ref: "quest/m0/landed-by-window",
			head_sha: sha(202),
			deleted: false,
			observed_at: iso(landedAt),
		},
	]);
	await insert(db, "queue_landings", [
		{
			repository,
			repository_id: id,
			number: 1,
			base: "main",
			candidate: sha(11),
			commit: sha(101),
			at: iso(landedAt),
		},
		// Prefer PR 1’s exact match over a later fallback, and PR 2’s latest fallback over an earlier one.
		{
			repository,
			repository_id: id,
			number: 1,
			base: "main",
			candidate: sha(99),
			commit: null,
			at: iso(landedAt + 600_000),
		},
		{
			repository,
			repository_id: id,
			number: 2,
			base: "main",
			candidate: sha(22),
			commit: null,
			at: iso(landedAt - 10_000),
		},
		{ repository, repository_id: id, number: 2, base: "main", candidate: sha(21), commit: null, at: iso(landedAt) },
		{ repository, repository_id: id, number: 3, base: "main", candidate: sha(31), commit: null, at: iso(landedAt) },
		{
			repository,
			repository_id: id,
			number: 4,
			base: "main",
			candidate: sha(41),
			commit: sha(42),
			at: iso(landedAt),
		},
	]);
	expect(
		await read(`SELECT number, head_sha, tested_head FROM v_landed WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, head_sha: sha(101), tested_head: sha(11) },
		{ number: 2, head_sha: sha(202), tested_head: sha(21) },
	]);
	expect(
		await read(`SELECT number, landed FROM v_wasted_spend WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, landed: 1 },
		{ number: 2, landed: 1 },
		{ number: 3, landed: 0 },
		{ number: 4, landed: 0 },
	]);
	// v_claims frees PR 1's claim branch via exact landed commit match, while keeping PR 2's branch claimed (no time-window fallback on claims).
	expect(await read(`SELECT quest FROM v_claims WHERE repository = '${repository}' ORDER BY quest`)).toEqual([
		{ quest: "quest/m0/landed-by-window.md" },
	]);
});
