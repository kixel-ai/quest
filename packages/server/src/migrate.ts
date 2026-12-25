// Applies packages/server/migrations/NNNN_name.sql in order, once each, recording each in `schema_migrations`.
//
// ClickHouse DDL is not transactional, so every statement is idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`): a
// migration that failed partway runs again whole on the next start. An applied migration whose file has since
// changed fails the run; add a new migration instead.
//
// The read-only role, its settings profile, and `quest_ro` are not migrations: `migrate()` replaces them whole on every
// start, so a database-only restore onto a fresh server gets them back and any drift is reset. Change them here, never
// in a new migration.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type Connection, exec, rows } from "./shared/clickhouse";

/** The database production's schema lives in, which the baseline's materialized views name. */
export const DATABASE = "quest";

/** The read-only user `migrate()` recreates for `database` on every run. */
export const readonlyUser = (database: string): string => `${database}_ro`;

/** The read-only user `/api/query` connects as. */
export const READONLY_USER = readonlyUser(DATABASE);

// A file URL rather than Bun's `import.meta.dir`, so the CLI suite, which runs on every host, can load the real migrations.
const DIRECTORY = fileURLToPath(new URL("../migrations", import.meta.url));
const LEGACY_CUTOVER_VERSION = 69;
const LEGACY_CUTOVER_CHECKSUM = "306b9da152b956ebff2c4f4e7daa54aed1ab4258d5c852e48fbb4d841f6412a8";

/** One migration file. */
interface Migration {
	version: number;
	name: string;
	sql: string;
	checksum: string;
}

/** The migrations in `directory`, in version order, failing on a malformed name or a repeated version. */
export function migrations(directory = DIRECTORY): Migration[] {
	const list = readdirSync(directory)
		.filter((file) => file.endsWith(".sql") && file !== "views.sql")
		.map((file) => {
			const match = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(file);
			if (match === null) throw new Error(`${file}: a migration is named NNNN_name.sql`);
			const sql = readFileSync(join(directory, file), "utf8");
			return {
				version: Number(match[1]),
				name: match[2]!,
				sql,
				checksum: createHash("sha256").update(sql).digest("hex"),
			};
		})
		.sort((a, b) => a.version - b.version);
	list.forEach((migration, i) => {
		if (migration.version !== i + 1) throw new Error(`migration ${i + 1} is missing or repeated`);
	});
	return list;
}

/** The plain views, refreshed on every startup rather than tracked as immutable migrations. */
export function views(directory = DIRECTORY): string[] {
	return statements(readFileSync(join(directory, "views.sql"), "utf8"));
}

/**
 * A migration's statements. Each ends with `;` at the end of a line, and no other line does, so a statement's own
 * semicolons (in strings or comments) never split it.
 */
export function statements(sql: string): string[] {
	const list: string[] = [];
	let current: string[] = [];
	for (const line of sql.split("\n")) {
		current.push(line);
		if (/;\s*$/.test(line)) {
			const statement = current.join("\n").replace(/;\s*$/, "").trim();
			if (stripComments(statement) !== "") list.push(statement);
			current = [];
		}
	}
	if (stripComments(current.join("\n")) !== "") throw new Error("a migration's last statement lacks its `;`");
	return list;
}

const stripComments = (sql: string): string => sql.replace(/^\s*--.*$/gm, "").trim();

/**
 * The read-only access entities, each replaced whole so a run leaves exactly these. The settings are CONST, so no query
 * can lift them; `final` applies FINAL to every table read, so even a raw-table query sees one row per key; and one
 * hash table per join keeps the views' joins under the memory bound, which a read-only user cannot change. Compiling
 * expressions stays off: these queries spend their time planning, and LLVM added up to 0.4 s to a 0.5 s one.
 */
function readerStatements(database: string, passwordHash: string): string[] {
	// The role and its settings profile share a name.
	const role = `${database}_reader`;
	const user = readonlyUser(database);
	return [
		`CREATE SETTINGS PROFILE OR REPLACE ${role} SETTINGS
			readonly = 1 CONST,
			max_execution_time = 10 CONST,
			max_memory_usage = 1000000000 CONST,
			max_result_rows = 100000 CONST,
			max_result_bytes = 67108864 CONST,
			result_overflow_mode = 'throw' CONST,
			final = 1 CONST,
			join_algorithm = 'hash' CONST,
			compile_expressions = 0 CONST,
			compile_aggregate_expressions = 0 CONST,
			compile_sort_description = 0 CONST`,
		`CREATE ROLE OR REPLACE ${role}`,
		`GRANT SELECT ON ${database}.* TO ${role}`,
		`CREATE USER OR REPLACE ${user}
			IDENTIFIED WITH sha256_hash BY '${passwordHash}'
			DEFAULT DATABASE ${database}
			SETTINGS PROFILE ${role}`,
		`GRANT ${role} TO ${user}`,
		`ALTER USER ${user} DEFAULT ROLE ${role}`,
	];
}

/** What a run applied, by version. */
export interface Applied {
	applied: number[];
}

/**
 * Create the database, apply each pending migration, and recreate the read-only role and user with `readonlyPassword`,
 * as `admin`'s user, which needs DDL and access-management rights. Tests pass a `database` of their own, whose role and
 * user are named after it, to share one server.
 */
export async function migrate(
	admin: Omit<Connection, "database">,
	readonlyPassword: string,
	list = migrations(),
	{ database = DATABASE }: { database?: string } = {},
): Promise<Applied> {
	if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(database)) throw new Error(`not a database name: ${database}`);
	if (readonlyPassword === "") throw new Error("the read-only user needs a password");
	await exec(admin, `CREATE DATABASE IF NOT EXISTS ${database}`);
	const db: Connection = { ...admin, database };
	await exec(
		db,
		`CREATE TABLE IF NOT EXISTS schema_migrations (
			version UInt32,
			name String,
			checksum FixedString(64),
			applied_at DateTime64(3, 'UTC') DEFAULT now64(3)
		) ENGINE = ReplacingMergeTree(applied_at) ORDER BY version`,
	);
	const done = new Map(
		(
			await rows<{ version: number; checksum: string }>(db, "SELECT version, checksum FROM schema_migrations FINAL")
		).map((row) => [row.version, row.checksum]),
	);
	const schema = list.find((migration) => migration.version === 1);
	if (schema === undefined) throw new Error("migration 0001_schema.sql is missing");
	const applied: number[] = [];
	if (
		done.size === LEGACY_CUTOVER_VERSION &&
		done.get(LEGACY_CUTOVER_VERSION) === LEGACY_CUTOVER_CHECKSUM &&
		[...done.keys()].every((version) => version >= 1 && version <= LEGACY_CUTOVER_VERSION)
	) {
		// A restart after inserting the new baseline only needs to finish deleting the old entries.
		if (done.get(1) !== schema.checksum) {
			await exec(
				db,
				`INSERT INTO schema_migrations (version, name, checksum) VALUES (1, '${schema.name}', '${schema.checksum}')`,
			);
			applied.push(1);
		}
		await exec(db, "ALTER TABLE schema_migrations DELETE WHERE version > 1 SETTINGS mutations_sync = 1");
		done.clear();
		done.set(1, schema.checksum);
	} else {
		for (const [version, checksum] of done) {
			const migration = list.find((m) => m.version === version);
			if (migration === undefined) throw new Error(`the database holds migration ${version}, which this server lacks`);
			if (migration.checksum !== checksum)
				throw new Error(`migration ${version}_${migration.name} changed after it was applied; add a new migration`);
		}
	}
	for (const migration of list) {
		if (done.has(migration.version)) continue;
		// The baseline's materialized views read `quest.` tables by name. Its checksum still covers the file's own bytes.
		for (const statement of statements(migration.sql))
			await exec(db, database === DATABASE ? statement : statement.replace(/\bFROM quest\./g, `FROM ${database}.`));
		await exec(
			db,
			`INSERT INTO schema_migrations (version, name, checksum) VALUES (${migration.version}, '${migration.name}', '${migration.checksum}')`,
		);
		applied.push(migration.version);
	}
	for (const statement of views()) await exec(db, statement);
	// Keep the password out of both the statement and ClickHouse's query log.
	const hash = createHash("sha256").update(readonlyPassword).digest("hex");
	for (const statement of readerStatements(database, hash)) await exec(db, statement);
	return { applied };
}
