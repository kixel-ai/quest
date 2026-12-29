// What migrate() does to a server whose roles, profiles and schema it changes, so on a private one. Other suites share a
// server and lease a database.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE, migrate, migrations, READONLY_USER, statements } from "@kixel-ai/quest-server/migrate";
import { ClickHouseError, type Connection, exec, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { startClickHouse, stopRefreshes, type TestServer } from "@kixel-ai/quest-server/test/clickhouse";
import { finding, pull, reviewRun, round, session } from "@kixel-ai/quest-server/test/seed";

// One relative literal, so `workspace = "js"` reads the server's migrations into this package's digest.
const MIGRATIONS = join(import.meta.dir, "../../packages/server/migrations");
const PASSWORD = "reader-secret";

let server: TestServer;
let db: Connection;
let reader: Connection;

beforeAll(async () => {
	server = await startClickHouse();
	db = { ...server.admin, database: DATABASE };
	reader = { ...db, user: READONLY_USER, password: PASSWORD };
	await server.phase("migrate", async () => {
		expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: migrations().map((m) => m.version) });
	});
	await stopRefreshes(db);
	await insert(db, "sessions", [session({ session: "kept" })]);
});

afterAll(async () => {
	await server?.stop();
});

/** Rows of `sql` as the read-only user, as `/api/query` would run it. */
const read = <T = Record<string, unknown>>(sql: string) => rows<T>(reader, sql);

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

test("a restart recreates a missing read-only role and user, and resets drifted ones, without re-applying migrations", async () => {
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
	// A drifted role, user, and profile are reset too.
	await exec(db, "GRANT INSERT ON quest.* TO quest_reader");
	await exec(db, `GRANT CREATE TABLE ON quest.* TO ${READONLY_USER}`);
	await exec(db, "ALTER SETTINGS PROFILE quest_reader SETTINGS readonly = 0, max_execution_time = 100");
	expect(await readerGrants()).not.toEqual(grants);
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await readerGrants()).toEqual(grants);
	expect(grants).toEqual([
		expect.objectContaining({ role_name: "quest_reader", access_type: "SELECT", database: DATABASE, table: null }),
		expect.objectContaining({
			role_name: "quest_reader",
			access_type: "SELECT",
			database: "system",
			table: "view_refreshes",
		}),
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

test("replaying the baseline and its table retirements preserves populated tables and the full schema", async () => {
	const beforeRows = await rows(
		db,
		"SELECT harness, session, repository FROM sessions FINAL ORDER BY harness, session",
	);
	const before = await schemaSnapshot(db);
	// Replaying 0001 alone would recreate the three tables that 0024 retires.
	for (const file of ["0001_schema.sql", "0024_retire_decisions_quota.sql"])
		for (const statement of statements(readFileSync(join(MIGRATIONS, file), "utf8"))) await exec(db, statement);
	expect(await rows(db, "SELECT harness, session, repository FROM sessions FINAL ORDER BY harness, session")).toEqual(
		beforeRows,
	);
	expect(await schemaSnapshot(db)).toEqual(before);
});

test("findings posted before every post was checked remain unproven", async () => {
	const admin = server.admin;
	const old = { ...admin, database: "quest_before_checks" };
	const all = migrations();
	const verified = all.find((m) => m.name === "verified_findings")!;
	const before = all.filter((m) => m !== verified);
	await migrate(admin, PASSWORD, before, old);
	const posted = (session: string, number: number, push_verified: boolean | null) => ({
		review_runs: [reviewRun({ number, run: session, push_verified })],
		review_rounds: [round({ number, run: session, session, findings: 1, notes: 1 })],
		review_findings: [1, 2].flatMap((n) =>
			[false, true].map((note) => finding({ number, session, note, finding: n, push_verified: undefined })),
		),
		finding_outcomes: [
			{
				repository: "kixel-ai/quest",
				number,
				harness: "codex",
				session,
				round: 1,
				finding: 1,
				outcome: "fixed",
				reason: "Fixed.",
			},
		],
	});
	for (const rows of [posted("writer", 1, true), posted("reader", 2, false), posted("unknown", 3, null)])
		for (const [table, values] of Object.entries(rows)) await insert(old, table, values);
	expect(await migrate(admin, PASSWORD, all, old)).toEqual({ applied: [verified.version] });
	expect(
		await rows(old, "SELECT session, note, finding FROM review_findings WHERE push_verified ORDER BY note"),
	).toEqual([]);
	expect(await rows(old, "SELECT 1 FROM finding_outcomes WHERE push_verified")).toEqual([]);
});

async function schemaSnapshot(connection: Connection) {
	const excluded = "('schema_migrations', 'otel_spans', 'breakages', 'transcripts', 'junit_results')";
	return {
		columns: await rows(
			connection,
			`SELECT table, name, type, default_kind, default_expression, comment
			FROM system.columns WHERE database = currentDatabase() AND table NOT IN ${excluded}
			AND NOT startsWith(table, '.inner_id.') AND NOT startsWith(table, '.tmp.inner_id.') ORDER BY table, name`,
		),
		tables: await rows<{ name: string; create_table_query: string }>(
			connection,
			`SELECT name, engine_full, sorting_key, primary_key, create_table_query
			FROM system.tables WHERE database = currentDatabase() AND name NOT IN ${excluded}
			AND NOT startsWith(name, '.inner_id.') AND NOT startsWith(name, '.tmp.inner_id.') ORDER BY name`,
		),
	};
}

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

test("the server's own refresh matches a stored session to a PR that opens later, and survives a restart", async () => {
	const at = "2030-03-04 12:00:00.000";
	await insert(db, "sessions", [
		session({ repository: "refresh/repo", session: "waiting", branch: "fix", start: at, end: at }),
	]);
	const refresh = async () => {
		await exec(db, "SYSTEM START VIEW session_attribution_refresh");
		try {
			await exec(db, "SYSTEM REFRESH VIEW session_attribution_refresh");
			await exec(db, "SYSTEM WAIT VIEW session_attribution_refresh");
		} finally {
			await exec(db, "SYSTEM STOP VIEW session_attribution_refresh");
			await exec(db, "SYSTEM WAIT VIEW session_attribution_refresh");
		}
		return read("SELECT pulls FROM v_sessions WHERE session = 'waiting'");
	};
	expect(await refresh()).toEqual([{ pulls: [] }]);
	await insert(db, "pulls", [
		pull({ repository: "refresh/repo", number: 5, head_ref: "fix", head_repository: "refresh/repo" }),
	]);
	expect(await migrate(server.admin, PASSWORD)).toEqual({ applied: [] });
	expect(await refresh()).toEqual([{ pulls: [5] }]);
});
