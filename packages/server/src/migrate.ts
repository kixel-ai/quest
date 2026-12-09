// Applies packages/server/migrations/NNNN_name.sql in order, once each, recording each in `schema_migrations`.
//
// ClickHouse DDL is not transactional, so every statement is idempotent (`IF NOT EXISTS`, `CREATE OR REPLACE`): a
// migration that failed partway runs again whole on the next start. An applied migration whose file has since
// changed fails the run; add a new migration instead.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type Connection, exec, rows } from "./shared/clickhouse";

/** The one database the schema lives in; the read-only role's grants name it. */
export const DATABASE = "quest";

/** The read-only user `/api/query` connects as, whose role and settings profile the migrations create. */
export const READONLY_USER = "quest_ro";

/** The read-only user Grafana connects as, whose settings profile bounds its queries and enables ClickHouse's query cache. */
export const GRAFANA_USER = "quest_grafana";

// A file URL rather than Bun's `import.meta.dir`, so the CLI suite, which runs on every host, can load the real migrations.
const DIRECTORY = fileURLToPath(new URL("../migrations", import.meta.url));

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
		.filter((file) => file.endsWith(".sql"))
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

/** What a run applied, by version. */
export interface Applied {
	applied: number[];
}

/**
 * Create the database, apply each pending migration, and set the read-only user's password, as `connection`'s user,
 * which needs DDL and access-management rights.
 */
export async function migrate(
	admin: Omit<Connection, "database">,
	readonlyPassword: string,
	list = migrations(),
): Promise<Applied> {
	if (readonlyPassword === "") throw new Error("the read-only user needs a password");
	await exec(admin, `CREATE DATABASE IF NOT EXISTS ${DATABASE}`);
	const db: Connection = { ...admin, database: DATABASE };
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
			await rows<{ version: number; checksum: string }>(
				db,
				"SELECT version, checksum FROM schema_migrations FINAL",
			)
		).map((row) => [row.version, row.checksum]),
	);
	for (const [version, checksum] of done) {
		const migration = list.find((m) => m.version === version);
		if (migration === undefined)
			throw new Error(`the database holds migration ${version}, which this server lacks`);
		if (migration.checksum !== checksum)
			throw new Error(`migration ${version}_${migration.name} changed after it was applied; add a new migration`);
	}
	const applied: number[] = [];
	for (const migration of list) {
		if (done.has(migration.version)) continue;
		for (const statement of statements(migration.sql)) await exec(db, statement);
		await exec(
			db,
			`INSERT INTO schema_migrations (version, name, checksum) VALUES (${migration.version}, '${migration.name}', '${migration.checksum}')`,
		);
		applied.push(migration.version);
	}
	await setPassword(db, READONLY_USER, readonlyPassword);
	return { applied };
}

/** Set a user the migrations create to accept `password`, or with `null`, none, so a removed secret stops working. */
export async function setPassword(
	db: Connection,
	user: typeof READONLY_USER | typeof GRAFANA_USER,
	password: string | null,
) {
	if (password === "") throw new Error(`${user} needs a password`);
	// Stored as its hash, so neither the statement nor ClickHouse's query log holds the password. The all-zero hash, as
	// the migrations create the users with, matches no password.
	const hash = password === null ? "0".repeat(64) : createHash("sha256").update(password).digest("hex");
	await exec(db, `ALTER USER ${user} IDENTIFIED WITH sha256_hash BY '${hash}'`);
}
