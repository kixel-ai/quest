import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import * as fanout from "../src/fanout";
import { stream } from "../src/forge";
import { POSTS, posted } from "../src/records";
import { ALERT_VIEWS, asD1, METRIC_VIEWS, RECORD_TABLES } from "../src/store";
import * as views from "../src/views";

/** The tables in D1 that are views of the raw store: every one a stream derives there. */
export const VIEWS = [...POSTS.tables.map((table) => table.name), "alert_routes"];

/** Repository `id`'s own database, where its record views are, as D1's API runs it. */
export const viewsOf = (id: number) => asD1(fanout.index(env, id));

const MOVED = new RegExp(`\\b(${RECORD_TABLES.join("|")})\\b`);

/** Where a test's statement `sql` runs: repository `id`'s database when it names a table there, else D1. */
export const dbFor = (id: number, sql: string): D1Database => (MOVED.test(sql) ? viewsOf(id) : env.DB);

/** The record views the logs derive, which rebuild from them; the workflow series derive from them instead. */
const DERIVED = RECORD_TABLES.filter((table) => !table.startsWith("workflow_"));

/** The tables of each repository's object that are views of the logs: its own log's and the posts log's. */
export const OBJECT_VIEWS = [
	...new Set([...stream(0, fanout.index(env, 0)).tables.map((table) => table.name), ...DERIVED, ...ALERT_VIEWS]),
];

/** Every repository D1 indexes, whose objects hold views. */
async function indexed(): Promise<number[]> {
	const { results } = await env.DB.prepare("SELECT id FROM repositories ORDER BY id").all<{ id: number }>();
	return results.map((row) => row.id);
}

/** Every object the raw store holds under `prefix`, by key, as text. */
export async function stored(prefix: string): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	for (let cursor: string | undefined; ; ) {
		const listed = await env.RAW.list({ prefix, cursor });
		for (const { key } of listed.objects) found.set(key, (await (await env.RAW.get(key))?.text()) ?? "");
		if (!listed.truncated) return found;
		cursor = listed.cursor;
	}
}

/** Every key the raw store holds under `prefix`. */
async function keys(prefix: string): Promise<string[]> {
	const found: string[] = [];
	for (let cursor: string | undefined; ; ) {
		const listed = await env.RAW.list({ prefix, cursor });
		found.push(...listed.objects.map((object) => object.key));
		if (!listed.truncated) return found;
		cursor = listed.cursor;
	}
}

let behind = false;

/** The views' rows as the last {@link resetRaw} left them, as {@link stillSeeded} reads them. */
let seeded: string | undefined;

/** Marks a test that writes a view's rows itself, which no log holds, so its rebuild is not compared. */
export function behindTheLog(): void {
	behind = true;
}

/**
 * Empties the raw store and forgets each log's head, so a test starts as the deploy that first has a raw store: the
 * rows it then writes itself, before anything is read or sent, are the rows from before it. Each repository object's
 * metric tables are emptied too.
 */
export async function resetRaw(): Promise<void> {
	behind = false;
	const logs = await keys("log/");
	const streams = new Set(logs.map((key) => key.slice("log/".length, key.lastIndexOf("/"))));
	const all = [...logs, ...(await keys("transcripts/"))];
	// The most keys one call deletes.
	for (let i = 0; i < all.length; i += 1000) await env.RAW.delete(all.slice(i, i + 1000));
	const cursors = await env.DB.prepare("SELECT stream FROM raw_cursors").all<{ stream: string }>();
	const repositories = await env.DB.prepare("SELECT id FROM repositories").all<{ id: number }>();
	for (const { id } of repositories.results) streams.add(`repository/${id}`);
	// A log's head keeps only keys, which are deleted rather than the whole object: `deleteAll` drops and recreates
	// its SQLite database, about 5% of test/access.test.ts's CPU.
	for (const name of new Set([...streams, ...cursors.results.map((row) => row.stream), "posts"]))
		await runInDurableObject(env.LOG.get(env.LOG.idFromName(name)), async (_, state) => {
			await state.storage.delete([...(await state.storage.list()).keys()]);
		});
	// What indexes the log goes with it.
	await env.DB.batch([
		env.DB.prepare("DELETE FROM raw_cursors"),
		env.DB.prepare("DELETE FROM raw_skipped"),
		env.DB.prepare("DELETE FROM posts_by_repository"),
		env.DB.prepare("DELETE FROM posts_index_holders"),
		env.DB.prepare("DELETE FROM alert_routes"),
	]);
	// Each repository's views of the logs, what was judged of its measurements, and its writers' notes of where they
	// stood, which derive again once read.
	const ids = [...streams].filter((name) => name.startsWith("repository/")).map((name) => Number(name.slice(11)));
	for (const id of new Set([...ids, ...(await indexed())]))
		await runInDurableObject(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))), (_, state) =>
			forgetViews(state.storage),
		);
	seeded = await storedViews();
}

/**
 * Every row of every view, D1's and each indexed repository's object's, as they are stored: unlike {@link viewRows},
 * it derives nothing, so reading it changes nothing a test sees.
 */
async function storedViews(): Promise<string> {
	const rows: [string, string[]][] = [];
	for (const table of VIEWS) {
		const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
		rows.push([table, results.map((row) => JSON.stringify(row)).sort()]);
	}
	for (const id of await indexed())
		await runInDurableObject(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))), (_, state) => {
			// A removal drops an object's views until its next read creates them again.
			const tables = new Set(
				state.storage.sql
					.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
					.toArray()
					.map((row) => row.name),
			);
			for (const table of OBJECT_VIEWS) {
				if (!tables.has(table)) continue;
				const found = [...state.storage.sql.exec(`SELECT * FROM ${table}`)].map((row) => JSON.stringify(row));
				rows.push([`${id}/${table}`, found.sort()]);
			}
		});
	return JSON.stringify(rows);
}

/**
 * Whether the test since the last {@link resetRaw} logged nothing and left every view's rows as it found them, so
 * rebuilding the views could only give back that seed: an update in place counts as a change as much as an insert.
 */
async function stillSeeded(): Promise<boolean> {
	if ((await env.RAW.list({ prefix: "log/", limit: 1 })).objects.length > 0) return false;
	return seeded !== undefined && (await storedViews()) === seeded;
}

/**
 * Empties every table of a Durable Object's SQLite, keeping its schema, where `deleteAll` would drop and recreate the
 * whole database for the object's next open to build again.
 */
export function emptyTables(storage: DurableObjectStorage): void {
	const tables = storage.sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
		)
		.toArray();
	storage.transactionSync(() => {
		for (const { name } of tables) storage.sql.exec(`DELETE FROM "${name}"`);
	});
}

/** Empties the views in repository `id`'s object, as dropping them would. */
export async function dropViews(id: number): Promise<void> {
	const views = viewsOf(id);
	await views.batch(DERIVED.map((table) => views.prepare(`DELETE FROM ${table}`)));
}

/**
 * Resets the raw store with repository `id`'s record views as the seeds at the head of its log and the posts log, as a
 * log seeded before D1 dropped those tables holds the rows from before it.
 */
export async function intoSeeds(id: number): Promise<void> {
	const db = viewsOf(id);
	const logs = [stream(id, fanout.index(env, id)), posted(id, db)];
	const seeds: { log: string; table: string; rows: Record<string, unknown>[] }[] = [];
	for (const log of logs)
		for (const table of log.tables.filter((table) => table.gone)) {
			const where = table.where ?? { sql: "true", bind: [] };
			const { results } = await db
				.prepare(`SELECT * FROM ${table.name} WHERE ${where.sql}`)
				.bind(...where.bind)
				.all<Record<string, unknown>>();
			seeds.push({ log: log.name, table: table.name, rows: results });
		}
	await resetRaw();
	for (const { log, table, rows } of seeds)
		if (rows.length > 0)
			await env.RAW.put(
				`log/${log}/${"0".repeat(16)}-${table}-${"0".repeat(8)}.json`,
				JSON.stringify({ kind: "rows", at: Date.now(), context: { table }, body: rows }),
			);
	for (const log of logs)
		await env.LOG.get(env.LOG.idFromName(log.name)).tables(
			[],
			log.tables.filter((table) => table.gone).map((table) => table.name),
		);
}

/**
 * Drops a repository object's views of the logs, what was judged of its measurements, and what its writers noted of
 * them, keeping its index.
 */
async function forgetViews(storage: DurableObjectStorage): Promise<void> {
	for (const key of (await storage.list()).keys())
		if (key.startsWith("raw:") || key.startsWith("runs:")) await storage.delete(key);
	storage.transactionSync(() => {
		for (const table of [
			...RECORD_TABLES,
			...METRIC_VIEWS,
			...ALERT_VIEWS,
			"judged_runs",
			"raw_cursors",
			"raw_skipped",
			"run_reads",
		])
			storage.sql.exec(`DELETE FROM ${table}`);
	});
}

/** Every row of every view, D1's and each indexed repository's, each table's in a fixed order. */
export async function viewRows(): Promise<Record<string, string[]>> {
	const rows: Record<string, string[]> = {};
	for (const table of VIEWS) {
		const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
		rows[table] = results.map((row) => JSON.stringify(row)).sort();
	}
	// As a read first derives the views an object never derived, as after its repository was removed and indexed again,
	// and as the sweep brings each up to the posts log, as one a session left derives that only once it reads on.
	for (const id of await indexed()) {
		await viewsOf(id).prepare("SELECT 1 FROM runs LIMIT 0").all();
		await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).replayPosts();
	}
	for (const table of OBJECT_VIEWS) rows[table] = [];
	// Read in the object, since a view can hold more than one call to it returns. The workflow series derive from the
	// views, not the log, so a rebuild leaves them.
	for (const id of await indexed())
		await runInDurableObject(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))), (_, state) => {
			for (const table of OBJECT_VIEWS)
				for (const row of state.storage.sql.exec(`SELECT * FROM ${table}`))
					rows[table]?.push(JSON.stringify([id, row]));
		});
	for (const table of OBJECT_VIEWS) rows[table]?.sort();
	return rows;
}

/**
 * Rebuilds every view from the raw store and expects the rows it had: what makes each test a check of the replay. A
 * test that logged nothing and changed no view's row has nothing to replay, so it skips dropping and recreating them.
 */
export async function expectRebuilt(): Promise<void> {
	if (behind || (await stillSeeded())) return;
	const before = await viewRows();
	for await (const done of views.rebuild(env)) expect(done.skipped, done.stream).toBe(0);
	expect(await viewRows()).toEqual(before);
}
