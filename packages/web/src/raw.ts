import { DurableObject } from "cloudflare:workers";
import { notify } from "./live";
import { chunks, fits } from "./records";
import * as store from "./store";

// The raw store: an R2 bucket that keeps everything the views derive from, as it arrived, forever: each post, and each
// read of a repository from its forge. Each is one immutable object in a stream's log, `log/<stream>/<stamp>.json`,
// whose keys sort in the order they were appended. The tables that serve pages are views of it, written by nothing but
// replaying a stream's log in key order past a cursor, so they hold exactly the entries up to it. A stream's views may
// span databases, D1 and a repository's object: each is a stream of the log's name with its own cursor beside its
// tables, and one writer appends once and replays each in turn. A rebuild replays the whole log into shadow tables and
// swaps their rows in at once, so a reader never sees a view in part.
// Transcripts are the one thing here that can be deleted, so they live outside the log, under `transcripts/`.

/** One object of a stream's log. */
export interface Entry {
	/** What it is, which names how its stream derives from it. */
	kind: string;
	/** When it was appended, epoch ms. */
	at: number;
	/** What the Worker knew then that deriving needs and the body does not say, such as who sent it. */
	context: unknown;
	/** What arrived, unchanged: a post's text as sent, or a forge's responses as parsed. */
	body: unknown;
}

/** A table a stream derives, and which of its rows are the stream's when it shares the table. */
export interface Table {
	name: string;
	where?: { sql: string; bind: unknown[] };
	/**
	 * Whether it joined its stream after the stream's logs began, so a log seeded before then copies its rows in on
	 * their own, before the first append that may derive into it.
	 */
	late?: true;
	/**
	 * Whether no seed copies its rows: every row derives from the log, none predating it, or D1 no longer holds them, so
	 * only a log seeded while it did has any.
	 */
	fresh?: true;
	/**
	 * Whether D1 drops it, after which only a seed written before then holds its rows from before the log: a log begun
	 * since has none to copy, and seeding one begun before that lacks the seed fails.
	 */
	gone?: true;
	/** The log's seed of another view that supplies this table's initial rows. */
	seedFrom?: string;
}

/** A statement on a stream's views, as D1 and a repository object's database (src/store.ts) both prepare one. */
export interface Prepared {
	bind(...values: unknown[]): Prepared;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
	run(): Promise<unknown>;
}

/** Where a stream's views are: D1, or a repository object's own database, each running a batch in one transaction. */
export interface Database {
	prepare(sql: string): Prepared;
	batch<T = Record<string, unknown>>(statements: Prepared[]): Promise<{ results: T[] }[]>;
}

/** What deriving an entry writes. */
export interface Derived {
	/**
	 * Batches too large to commit with the rest, each written while the views hold every entry before this one and no
	 * more, and again whenever a replay retries it, iterated anew: idempotent rows no page shows until `statements`
	 * commit.
	 */
	ahead?: AsyncIterable<Prepared[]>;
	/** The statements that commit with the cursor's move past the entry. */
	statements: Prepared[];
	/** No open page shows what it writes, as a heartbeat's beat, so its replay counts in `entries` but not `shown`. */
	unseen?: true;
}

/** The key and R2 size of a log object. */
export type Location = Pick<R2Object, "key" | "size">;

/**
 * One log, and views replaying it writes. A log may have several, each in its own database with its own cursor, as the
 * posts log has in D1 and in each repository's object: each is a stream of the same name, which names the others'
 * tables.
 */
export interface Stream {
	/** Its name under `log/`: `posts`, or `repository/<id>`. */
	name: string;
	/**
	 * The name of its views' cursor, where another stream of the same log keeps views in the same database; its name
	 * otherwise.
	 */
	cursor?: string;
	/** The tables only this stream's entries write, each replaced whole by a rebuild. */
	tables: Table[];
	/** Where its views, cursors, and skipped entries are; D1 when absent. */
	db?: Database;
	/** The tables the log's other views derive, whose rows from before the log this one passes over. */
	others?: Table[];
	/**
	 * What writes `entry`, at `key` in the log, into the views, from the two alone, so a replay writes what the first
	 * write did; `location` is null for an entry not yet appended. Its statements are prepared on `env.DB`, which
	 * is the views' database, and name each of the stream's tables with `shadow` before it: nothing for the views, or the
	 * prefix of the tables a rebuild fills.
	 */
	derive(env: Env, entry: Entry, shadow: string, location: Location | null): Promise<Derived | null>;
	/**
	 * A page of the objects that may derive here past `at`, complete through `through`. Null to read the log at
	 * `at` directly. Seeds are read from the log. `env` is the Worker's.
	 */
	index?(env: Env, at: string): Promise<{ objects: Location[]; through: string } | null>;
	/** What a rebuild's swap runs in its batch once the rows are in, for what the views keep apart from the log. */
	swapped?(env: Env): Prepared[];
	/**
	 * Of the rows a seed of `table` holds, those its views keep, and what runs after they are in, for a stream that keeps
	 * only part of a table its log seeded whole; every row, when absent.
	 */
	seeded?(env: Env, table: string, rows: Record<string, unknown>[], shadow: string): Kept;
}

/** The rows of a seed a stream keeps, and the statements that run once they are in. */
export interface Kept {
	rows: Record<string, unknown>[];
	after?: Prepared[];
}

/** `env` with `stream`'s views' database as its `DB`, as the stream's own code prepares its statements on. */
export const on = (env: Env, stream: Stream): Env =>
	stream.db === undefined ? env : (Object.create(env, { DB: { value: stream.db } }) as Env);

/** What a replay writes, and the cursor it follows: a stream's views, or the shadow tables a rebuild fills. */
interface Target {
	/** The row of `raw_cursors` that says how far its tables hold the log, and names its skipped entries. */
	cursor: string;
	/** What its tables' names begin with. */
	shadow: string;
}

/** The name of `stream`'s views' cursor. */
const own = (stream: Stream): string => stream.cursor ?? stream.name;

const views = (stream: Stream): Target => ({ cursor: own(stream), shadow: "" });

const shadows = (stream: Stream): Target => ({
	cursor: `rebuild/${own(stream)}`,
	shadow: `rebuild_${own(stream).replace(/\W/g, "_")}_`,
});

/** The kind of entry that holds rows a view already had when its stream's log began. */
const ROWS = "rows";

/** The kind of entry that fills the key of an append whose put failed and never landed, which derives nothing. */
const UNSENT = "unsent";

const prefix = (stream: Stream) => `log/${stream.name}/`;

/** The database `stream`'s views are in. */
const dbOf = (env: Env, stream: Stream): Database => stream.db ?? env.DB;

/** Every table of `stream`'s log that a seed may hold, its own and its other views'. */
const logged = (stream: Stream): Table[] =>
	[...stream.tables, ...(stream.others ?? [])].filter((table) => !table.fresh);

/** Where a cursor stands once the rows from before the log are in: after every seed, before every append. */
const seeded = (stream: Stream) => `${prefix(stream)}${"0".repeat(16)}~`;

/**
 * Whether views of `stream` replayed to `a` and to `b` hold the same entries: a replay ends only past every seed, so
 * any key short of where the seeds end stands where D1's cursor starts, which skips the seeds whose rows it has.
 */
export function sameKey(stream: Stream, a: string, b: string): boolean {
	const at = (key: string) => (key < seeded(stream) ? seeded(stream) : key);
	return at(a) === at(b);
}

const stub = (env: Env, stream: Stream) => env.LOG.get(env.LOG.idFromName(stream.name));

const JSON_OBJECT = { httpMetadata: { contentType: "application/json" } };

/** A stream's log head: it alone names the stream's keys and writes its objects, one at a time, so appends land in key order. */
export class Log extends DurableObject<Env> {
	#tail: Promise<unknown> = Promise.resolve();

	#serial<T>(op: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(op, op);
		this.#tail = run.catch(() => {});
		return run;
	}

	/**
	 * Appends `text` to `stream` and returns its key once R2 holds it. Refused as `unseeded` until the rows from before
	 * the log of each of `tables` are in it, and as `behind` when an entry was appended after `after`, the last one its
	 * caller saw. The Worker a deploy back names no tables, and only asks whether the log was ever seeded.
	 */
	append(
		stream: string,
		text: string,
		after?: string,
		tables?: string[],
	): Promise<{ key: string } | { refused: "unseeded" | "behind" }> {
		return this.#serial(async () => {
			let seeded = (await this.ctx.storage.get<boolean>("seeded")) === true;
			if (tables !== undefined) {
				const have = (await this.ctx.storage.get<string[]>("tables")) ?? [];
				seeded = tables.every((name) => have.includes(name));
			}
			if (!seeded) return { refused: "unseeded" as const };
			await this.#close();
			const head = await this.ctx.storage.get<string>("head");
			if (after !== undefined && head !== undefined && head > after) return { refused: "behind" as const };
			// Never a stamp twice, even when the clock steps back or the put fails.
			const stamp = Math.max(Date.now(), ((await this.ctx.storage.get<number>("last")) ?? 0) + 1);
			const key = `log/${stream}/${String(stamp).padStart(16, "0")}.json`;
			// Open until R2 answers: a put that fails may still have landed.
			await this.ctx.storage.put({ last: stamp, open: key });
			await this.env.RAW.put(key, text, JSON_OBJECT);
			await this.#close(true);
			return { key };
		});
	}

	/**
	 * Decides the entry a put left open before any later key is named, so none lands behind a replay that went past
	 * it. R2 holds it, which `held` says without asking, or else its key is filled with an entry that derives nothing:
	 * a put that failed may still be in flight, and the bucket's lock then refuses whichever of the two lands second.
	 */
	async #close(held = false): Promise<void> {
		const open = await this.ctx.storage.get<string>("open");
		if (open === undefined) return;
		if (!held && (await this.env.RAW.head(open)) === null) {
			const unsent: Entry = { kind: UNSENT, at: Date.now(), context: null, body: null };
			try {
				await this.env.RAW.put(open, JSON.stringify(unsent), JSON_OBJECT);
			} catch (error) {
				// The bucket's lock refuses a fill when the original put landed first, which decides the key as well.
				if ((await this.env.RAW.head(open)) === null) throw error;
			}
		}
		await this.ctx.storage.put("head", open);
		await this.ctx.storage.delete("open");
	}

	/** Decides the entry a failed append left open, so a replay then derives or passes it for good. */
	resolve(): Promise<void> {
		return this.#serial(() => this.#close());
	}

	/**
	 * Writes the seed at `key` of `table` unless the log holds it already, and false without writing it once the table
	 * is seeded: an entry may have derived into it since its rows were read. One at a time, so two seeders never both
	 * write it. The Worker a deploy back names no table.
	 */
	keep(key: string, text: string, table?: string): Promise<boolean> {
		return this.#serial(async () => {
			if (table !== undefined && ((await this.ctx.storage.get<string[]>("tables")) ?? []).includes(table)) return false;
			// The bucket's lock refuses to write an object again, so one already there is left as it is.
			if ((await this.env.RAW.head(key)) === null) await this.env.RAW.put(key, text, JSON_OBJECT);
			return true;
		});
	}

	/** Whether the rows from before the log are in it, first marking that they are when `mark`, as the Worker a deploy back asks. */
	async seeded(mark = false): Promise<boolean> {
		if (mark) await this.ctx.storage.put("seeded", true);
		return (await this.ctx.storage.get<boolean>("seeded")) === true;
	}

	/**
	 * The tables whose rows from before the log are in it, first adding `add`. A log seeded before they were counted
	 * holds `legacy`, the tables its stream then had.
	 */
	tables(legacy: string[], add: string[] = []): Promise<string[]> {
		return this.#serial(async () => {
			const kept = await this.ctx.storage.get<string[]>("tables");
			const have = kept ?? ((await this.ctx.storage.get<boolean>("seeded")) === true ? legacy : []);
			const now = [...new Set([...have, ...add])];
			if (now.length > (kept?.length ?? 0)) await this.ctx.storage.put({ tables: now, seeded: true });
			return now;
		});
	}
}

/**
 * The most rows one seed holds, and the most bytes of them past its first, so a replay holds few seeds at once and a
 * table of small rows, such as a repository's metric points, seeds in few queries. A table its stream began with keeps
 * the rows its seeds were first paged by, since the Worker a deploy back may have left a seeding of it unfinished,
 * whose kept pages a seeding paged otherwise would skip rows between.
 */
const SEED_ROWS = 10_000;
const FIRST_SEED_ROWS = 50;
const SEED_BYTES = 2 * 1024 * 1024;

/**
 * Copies the rows each of a stream's tables holds into the head of its log, once, before the first append that may
 * derive into it: they predate the raw store, so nothing else could rebuild them. An append or a rebuild seeds first.
 * Whoever seeds reads the same rows, since nothing derives into a table until it is seeded, so a seed another seeding
 * wrote is left as it is, and one finished first stops the rest. A table that joins a log seeded before it is copied
 * the same way, ahead of every entry: those the log already holds never derived into it, so what it holds then is
 * what they left of the rows from before.
 */
export async function seed(env: Env, stream: Stream): Promise<void> {
	const log = stub(env, stream);
	const legacy = logged(stream)
		.filter((table) => !table.late)
		.map((table) => table.name);
	const have = await log.tables(legacy);
	const missing = logged(stream).filter((table) => !have.includes(table.name));
	if (missing.length === 0) return;
	// The rows from before the log are D1's, wherever the views are now.
	const has = await columns(env.DB, logged(stream));
	for (const table of missing) {
		if (table.fresh) continue;
		// Once D1 drops it, a log begun since has none of its rows from before, and one begun before without its seed
		// lost them for good.
		if (table.gone && (has.get(table.name)?.size ?? 0) === 0) {
			if (have.length > 0)
				throw new Error(`the raw store's ${stream.name} log lacks the seed of ${table.name}, which D1 dropped`);
			continue;
		}
		const where = { sql: table.where?.sql ?? "true", bind: table.where?.bind ?? [] };
		const bytes = [...(has.get(table.name) ?? [])]
			.map((column) => `coalesce(length(cast("${column}" AS BLOB)), 0)`)
			.join(" + ");
		let after = 0;
		for (let page = 0; ; page++) {
			// Sized first, so a seed of large rows holds fewer of them.
			const { results: sizes } = await env.DB.prepare(
				`SELECT rowid AS id, ${bytes || "0"} AS bytes FROM ${table.name} WHERE rowid > ? AND ${where.sql}
				ORDER BY rowid LIMIT ${table.late ? SEED_ROWS : FIRST_SEED_ROWS}`,
			)
				.bind(after, ...where.bind)
				.all<{ id: number; bytes: number }>();
			const [first] = sizes;
			if (first === undefined) break;
			let last = first.id;
			let total = first.bytes;
			for (const size of sizes.slice(1)) {
				if (total + size.bytes > SEED_BYTES) break;
				total += size.bytes;
				last = size.id;
			}
			const { results: found } = await env.DB.prepare(
				`SELECT rowid AS _rowid, * FROM ${table.name} WHERE rowid > ? AND rowid <= ? AND ${where.sql}
				ORDER BY rowid`,
			)
				.bind(after, last, ...where.bind)
				.all<Record<string, unknown>>();
			after = last;
			if (found.length === 0) continue;
			const entry: Entry = {
				kind: ROWS,
				at: Date.now(),
				context: { table: table.name },
				body: found.map(({ _rowid, ...row }) => row),
			};
			// One an earlier or concurrent seeding wrote holds these rows already.
			const key = `${prefix(stream)}${"0".repeat(16)}-${table.name}-${String(page).padStart(8, "0")}.json`;
			if (!(await log.keep(key, JSON.stringify(entry), table.name))) return;
		}
	}
	// A log seeded before holds a cursor, which may stand past its entries, or none when D1 lost it. Views elsewhere
	// than D1 never held the rows from before the log, and derive them from its seeds.
	if (have.length === 0 && stream.db === undefined)
		await dbOf(env, stream)
			.prepare("INSERT INTO raw_cursors (stream, key) VALUES (?, ?) ON CONFLICT DO NOTHING")
			.bind(own(stream), seeded(stream))
			.run();
	const tables = await log.tables(
		legacy,
		missing.map((table) => table.name),
	);
	await joined(env, stream, tables);
}

/** The row of `raw_cursors` naming the tables that joined a stream whose rows D1 has seen seeded. */
const JOINED = (stream: Stream) => `joined/${stream.name}`;

/** Notes in D1 which of `seeded`, the tables a stream's log holds the rows of, joined it late. */
async function joined(env: Env, stream: Stream, seeded: string[]): Promise<void> {
	const late = stream.tables.filter((table) => table.late && seeded.includes(table.name)).map((table) => table.name);
	if (late.length > 0) await moving(dbOf(env, stream), JOINED(stream), JSON.stringify(late)).run();
}

/**
 * Rebuilds `stream`'s views when D1 is older than a table that joined its log: restored from a copy taken before the
 * table's rows were seeded, its views lack the rows only the seed holds, which sorts before the cursor, so no replay
 * reaches it.
 */
export async function restored(env: Env, stream: Stream): Promise<void> {
	const legacy = logged(stream)
		.filter((table) => !table.late)
		.map((table) => table.name);
	const late = stream.tables.filter((table) => table.late).map((table) => table.name);
	if (late.length === 0) return;
	const seeded = (await stub(env, stream).tables(legacy)).filter((name) => late.includes(name));
	if (seeded.length === 0) return;
	const known = await cursor(dbOf(env, stream), JOINED(stream));
	const noted = known === null ? [] : (JSON.parse(known) as string[]);
	if (seeded.every((name) => noted.includes(name))) return;
	await rebuild(env, stream);
	await joined(env, stream, seeded);
}

/**
 * Appends `entry` to `stream`'s log and returns its key; it is durable, and kept for good, once this resolves. With
 * `after`, the key `replay` last reached, it appends only if no entry followed that one, and is null otherwise: what
 * its caller checked against the views then missed an entry, so it replays and checks again.
 */
export async function append(env: Env, stream: Stream, entry: Entry): Promise<string>;
export async function append(env: Env, stream: Stream, entry: Entry, after: string): Promise<string | null>;
export async function append(env: Env, stream: Stream, entry: Entry, after?: string): Promise<string | null> {
	const text = JSON.stringify(entry);
	const tables = logged(stream).map((table) => table.name);
	let outcome = await stub(env, stream).append(stream.name, text, after, tables);
	if ("refused" in outcome && outcome.refused === "unseeded") {
		await seed(env, stream);
		outcome = await stub(env, stream).append(stream.name, text, after, tables);
	}
	if ("key" in outcome) return outcome.key;
	if (outcome.refused === "behind") return null;
	throw new Error(`the raw store's ${stream.name} log is not seeded`);
}

/** The columns each of `tables` has now in `db`. */
async function columns(db: Database, tables: Table[]): Promise<Map<string, Set<string>>> {
	const found = await db.batch<{ name: string }>(
		tables.map((table) => db.prepare(`SELECT name FROM pragma_table_info('${table.name}')`)),
	);
	return new Map(tables.map((table, i) => [table.name, new Set(found[i]?.results.map((row) => row.name))]));
}

/**
 * The statements that put back the rows a seed holds, given the columns its table `has` now. A seed keeps the columns
 * of the day it was written, for good, so one its table has since dropped is left out; a migration that renames or
 * reshapes a column of a view maps its seeds here. A row too large to bind as JSON, as escaping can make one D1 held,
 * binds its values one by one, so every row D1 held derives again. A stream keeping only part of a table keeps the rows
 * its `seeded` says.
 */
function rows(
	env: Env,
	stream: Stream,
	seed: { table: string; body: Record<string, unknown>[] },
	to: { shadow: string; has: Map<string, Set<string>> },
): Prepared[] {
	const db = dbOf(env, stream);
	const { table } = seed;
	const kept = stream.seeded?.(on(env, stream), table, seed.body, to.shadow);
	const held = kept?.rows ?? seed.body;
	const columns = Object.keys(held[0] ?? {}).filter((column) => to.has.get(table)?.has(column));
	if (held.length > 0 && columns.length === 0) throw new Error(`a seed of ${table} holds no column it has`);
	// Only the columns it inserts are bound, as a table seeded from another's rows takes few of them.
	const body = held.map((row) => Object.fromEntries(columns.map((column) => [column, row[column] ?? null])));
	const large = new Set(body.filter((row) => !fits(JSON.stringify(row))));
	return [
		...chunks(body.filter((row) => !large.has(row))).map((part) =>
			db
				.prepare(
					`INSERT INTO ${to.shadow}${table} (${columns.join(", ")})
				SELECT ${columns.map((column) => `value ->> '${column}'`).join(", ")} FROM json_each(?)`,
				)
				.bind(part),
		),
		...[...large].map((row) =>
			db
				.prepare(
					`INSERT INTO ${to.shadow}${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				)
				.bind(...columns.map((column) => row[column] ?? null)),
		),
		...(body[0] === undefined
			? []
			: store.seedFills(table, Object.keys(body[0]), to.has.get(table) ?? new Set(), `${to.shadow}${table}`)
		).map((sql) => db.prepare(sql)),
		...(kept?.after ?? []),
	];
}

/**
 * The most bytes of entries a replay holds at once, past the first, which parsed take several times that of an
 * object's memory, and the most statements it batches.
 */
const HELD = 8 * 1024 * 1024;
const BATCH = 64;

/** Where the tables that follow the cursor named `name` stand in their log, or null when there is no such cursor. */
async function cursor(db: Database, name: string): Promise<string | null> {
	const row = await db.prepare("SELECT key FROM raw_cursors WHERE stream = ?").bind(name).first<{ key: string }>();
	return row?.key ?? null;
}

/** The statement that aborts its batch unless the cursor named `name` stands at `key`, or is missing when that is null. */
const standing = (db: Database, name: string, key: string | null) =>
	// Inserting a NULL stream breaks its NOT NULL constraint, which aborts the batch.
	db
		.prepare(
			`INSERT INTO raw_cursors (stream, key) SELECT NULL, NULL
		WHERE (SELECT key FROM raw_cursors WHERE stream = ?1) IS NOT ?2`,
		)
		.bind(name, key);

/** The statement that moves the cursor named `name` to `key`. */
const moving = (db: Database, name: string, key: string) =>
	db
		.prepare(
			"INSERT INTO raw_cursors (stream, key) VALUES (?, ?) ON CONFLICT (stream) DO UPDATE SET key = excluded.key",
		)
		.bind(name, key);

/**
 * Runs `statements` and moves the cursor named `name` from `from` to `to`, all or nothing. False when another replay
 * moved the cursor first, which leaves nothing written.
 */
async function advance(db: Database, name: string, from: string, to: string, statements: Prepared[]): Promise<boolean> {
	try {
		await db.batch([standing(db, name, from), ...statements, moving(db, name, to)]);
		return true;
	} catch (err) {
		if ((await cursor(db, name)) === from) throw err;
		return false;
	}
}

/** One object of a log as a replay read it: its entry, why it holds none, or null for one passed over unread. */
type Read = (Location & { entry: Entry | Error }) | { key: string; entry: null };

/** Reads the next page and includes a cursor advance over any indexed gap after its last object. */
async function entries(env: Env, stream: Stream, at: string): Promise<{ page: Read[]; sparse: boolean }> {
	const seeds = stream.index !== undefined && at < seeded(stream);
	const indexed = seeds ? null : await stream.index?.(env, at);
	const listed = indexed ?? (await env.RAW.list({ prefix: prefix(stream), startAfter: at }));
	const through = seeds ? seeded(stream) : indexed?.through;
	const objects: Location[] = [];
	let held = 0;
	let complete = !("truncated" in listed) || !listed.truncated;
	for (const location of listed.objects) {
		if (through !== undefined && location.key > through) {
			complete = true;
			break;
		}
		held += location.size;
		if (held > HELD && objects.length > 0) {
			complete = false;
			break;
		}
		objects.push(location);
	}
	const page = await Promise.all(
		objects.map(async (location): Promise<Read> => {
			const { key } = location;
			const object = await env.RAW.get(key);
			if (object === null) throw new Error(`the raw store lost ${key}`);
			// Outside the parse: a body R2 fails to serve stops the replay, and only one that is not JSON is skipped.
			const text = await object.text();
			try {
				const entry: unknown = JSON.parse(text);
				if (typeof entry !== "object" || entry === null || typeof (entry as { kind?: unknown }).kind !== "string")
					throw new Error("not an entry with a kind");
				return { key, size: location.size, entry: entry as Entry };
			} catch (err) {
				const entry = new Error(`not JSON: ${err instanceof Error ? err.message : String(err)}`);
				return { key, size: location.size, entry };
			}
		}),
	);
	if (through !== undefined && complete && (page.at(-1)?.key ?? at) < through) page.push({ key: through, entry: null });
	return { page, sparse: indexed != null };
}

/** What SQLite answers when it refuses a statement for the values bound to it, which the same values always meet. */
const REFUSED = /SQLITE_(CONSTRAINT|TOOBIG|MISMATCH)/;

/** The statement that names the entry at `key` skipped by the replay following the cursor named `name`, and why. */
function skip(db: Database, name: string, key: string, err: unknown): Prepared {
	console.error(`skipping ${key}, which does not derive`, err);
	return db
		.prepare("INSERT OR REPLACE INTO raw_skipped (stream, key, error) VALUES (?, ?, ?)")
		.bind(name, key, err instanceof Error ? err.message : String(err));
}

/**
 * Why `entry` would not derive into `stream`'s views as they stand, or null when nothing says so: deriving its
 * statements throws, or D1 refuses them for the values they bind. A log keeps an entry for good, so whoever appends
 * asks first, and one refused is never kept to be skipped by every replay. It runs the statements in a batch its last
 * statement aborts, so it writes nothing. A failure that may be D1's own says nothing of the entry, which is then
 * appended to derive once D1 can. Only the statements that commit with the cursor are asked about, not the batches
 * written ahead of them.
 */
export async function refusal(env: Env, stream: Stream, entry: Entry): Promise<string | null> {
	const db = dbOf(env, stream);
	let statements: Prepared[];
	try {
		statements = (await stream.derive(on(env, stream), entry, "", null))?.statements ?? [];
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	// A view that derives nothing of it has nothing to refuse.
	if (statements.length === 0) return null;
	try {
		// The last fails as it runs, and for nothing D1 would refuse an entry's values for.
		await db.batch([...statements, db.prepare("SELECT json('{')")]);
	} catch (err) {
		const text = err instanceof Error ? err.message : String(err);
		if (REFUSED.test(text)) return text;
		if (!text.includes("malformed JSON"))
			console.error(`asking whether an entry of ${stream.name} derives failed`, err);
		return null;
	}
	throw new Error("a batch meant to abort committed");
}

/**
 * What a replay did: where its cursor then stood, the log's last key, how many entries it derived, how many of those
 * an open page shows, and those it skipped.
 */
export interface Replayed {
	key: string;
	entries: number;
	shown: number;
	skipped: string[];
}

/**
 * Derives every entry of `stream` past `to`'s cursor into its tables, in key order, each exactly once: an entry's
 * statements commit with the cursor's move past it, and a batch another replay beat writes nothing. Null when it has
 * no cursor. An entry is skipped, and named in `raw_skipped` with why, when it would fail the same way forever and
 * hold back every entry after it: its object is not JSON, deriving its statements throws, or D1 refuses them, alone
 * in their batch, for the values they bind. Any other failure of D1, which may be D1's own, stops the replay for the
 * next to retry. An entry's batches written ahead are written once every entry before it has committed. It reads only
 * relevant objects in its index's range, advancing the cursor across entries its index says derive nothing.
 */
async function follow(env: Env, stream: Stream, to: Target): Promise<Replayed | null> {
	const db = dbOf(env, stream);
	const others = new Set((stream.others ?? []).map((table) => table.name));
	let derived = 0;
	let seen = 0;
	const skipped: string[] = [];
	for (;;) {
		let at = await cursor(db, to.cursor);
		if (at === null) return null;
		const { page, sparse } = await entries(env, stream, at);
		if (page.length === 0) return { key: at, entries: derived, shown: seen, skipped };
		const has = page.some(({ entry }) => entry !== null && !(entry instanceof Error) && entry.kind === ROWS)
			? await columns(db, stream.tables)
			: new Map<string, Set<string>>();
		// Each entry of the page as derived, null for one that derives nothing, kept until it commits so a retry
		// derives it once.
		const made = new Map<number, Derived | Error | null>();
		const derivation = async (j: number): Promise<Derived | Error | null> => {
			const known = made.get(j);
			if (known !== undefined) return known;
			const read = page[j] as Read;
			const { entry } = read;
			let done: Derived | Error | null;
			try {
				if (entry instanceof Error) throw entry;
				if (entry === null || entry.kind === UNSENT) done = null;
				else if (entry.kind === ROWS) {
					const { table } = entry.context as { table: string };
					const target = stream.tables.find((t) => (t.seedFrom ?? t.name) === table);
					if (target !== undefined) {
						const seed = { table: target.name, body: entry.body as Record<string, unknown>[] };
						done = { statements: rows(env, stream, seed, { shadow: to.shadow, has }) };
					} else if (others.has(table)) done = null;
					else throw new Error(`${stream.name} does not derive ${table}`);
				} else done = await stream.derive(on(env, stream), entry, to.shadow, read);
			} catch (err) {
				done = err instanceof Error ? err : new Error(String(err));
			}
			made.set(j, done);
			return done;
		};
		// D1 bounds a batch as a whole, so entries that each fit may not fit together: a batch that fails is tried
		// again an entry at a time.
		let alone = false;
		let overtaken = false;
		for (let i = 0; i < page.length; ) {
			const statements: Prepared[] = [];
			const skips: string[] = [];
			let count = 0;
			let shown = 0;
			let j = i;
			while (j < page.length) {
				const { key } = page[j] as Read;
				let done = await derivation(j);
				if (done !== null && !(done instanceof Error) && done.ahead !== undefined) {
					// The entries before it commit first, so the cursor stands just before it.
					if (j > i) break;
					const wrote = await before(db, to.cursor, at, done.ahead);
					if (wrote === false) {
						overtaken = true;
						break;
					}
					if (wrote instanceof Error) done = wrote;
				}
				if (done instanceof Error) {
					statements.push(skip(db, to.cursor, key, done));
					skips.push(key);
				} else if (done !== null) {
					statements.push(...done.statements);
					count++;
					if (done.unseen === undefined) shown++;
				}
				j++;
				if (alone || statements.length >= BATCH) break;
			}
			if (overtaken) break;
			const next = (page[j - 1] as Read).key;
			// The shadows retry entries they read and retain the views' skip records in gaps they passed over.
			const preserved =
				sparse && to.shadow !== ""
					? [
							db
								.prepare(
									`INSERT INTO raw_skipped (stream, key, error)
								SELECT ?1, key, error FROM raw_skipped WHERE stream = ?2 AND key > ?3 AND key <= ?4
								AND key NOT IN (SELECT value FROM json_each(?5)) ON CONFLICT DO NOTHING`,
								)
								.bind(
									to.cursor,
									own(stream),
									at,
									next,
									JSON.stringify(page.slice(i, j).flatMap(({ entry, key }) => (entry === null ? [] : [key]))),
								),
						]
					: [];
			let moved: boolean;
			try {
				moved = await advance(db, to.cursor, at, next, [...statements, ...preserved]);
			} catch (err) {
				if (j - i > 1) {
					alone = true;
					continue;
				}
				if (!REFUSED.test(String(err))) throw err;
				moved = await advance(db, to.cursor, at, next, [skip(db, to.cursor, next, err), ...preserved]);
				count = 0;
				shown = 0;
				skips.push(next);
			}
			if (!moved) break;
			derived += count;
			seen += shown;
			skipped.push(...skips);
			at = next;
			for (; i < j; i++) made.delete(i);
		}
	}
}

/**
 * Writes `batches`, an entry's written ahead, each only while the cursor named `name` stands at `at`, just before the
 * entry. False when another replay moved the cursor first, and what D1 refused for the values bound; it throws any
 * other failure, which may be D1's own.
 */
async function before(
	db: Database,
	name: string,
	at: string,
	batches: AsyncIterable<Prepared[]>,
): Promise<boolean | Error> {
	for await (const batch of batches) {
		try {
			await db.batch([standing(db, name, at), ...batch]);
		} catch (err) {
			if ((await cursor(db, name)) !== at) return false;
			if (!REFUSED.test(String(err))) throw err;
			return err instanceof Error ? err : new Error(String(err));
		}
	}
	return true;
}

/**
 * Derives every entry of `stream` past its cursor into its views, as `follow` does. A stream with no cursor either
 * has the rows from before its log still to seed, which sets the cursor past them, or D1 lost the cursor, and with it
 * any say in which entries its rows hold: its views are then rebuilt from the whole log. D1 restored from an older
 * copy holds that copy's rows and its cursor, so the entries since derive as they first did.
 */
export async function replay(env: Env, stream: Stream): Promise<Replayed> {
	for (;;) {
		const done = await follow(env, stream, views(stream));
		if (done !== null) return done;
		await seed(env, stream);
		if ((await cursor(dbOf(env, stream), own(stream))) === null) await rebuild(env, stream);
	}
}

/**
 * The results of `statements` read while the views held `stream`'s log through exactly `key`, as `replay` returned
 * it, or null when the cursor has moved since.
 */
export async function reading<T>(env: Env, stream: Stream, key: string, statements: Prepared[]): Promise<T[][] | null> {
	const db = dbOf(env, stream);
	const [at, ...results] = await db.batch<{ key: string } & T>([
		db.prepare("SELECT key FROM raw_cursors WHERE stream = ?").bind(own(stream)),
		...statements,
	]);
	return at?.results[0]?.key === key ? results.map((r) => r.results) : null;
}

/**
 * Makes `stream`'s shadow tables anew, empty, each as its view is declared today with its indexes and no trigger, and
 * stands their cursor at the head of the log, all or nothing: what a rebuild another one overtakes then follows.
 */
async function shadow(env: Env, stream: Stream, to: Target): Promise<void> {
	const db = dbOf(env, stream);
	const names = stream.tables.map((table) => table.name);
	const { results } = await db
		.prepare(
			`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND sql IS NOT NULL
		AND tbl_name IN (SELECT value FROM json_each(?)) ORDER BY type DESC, name`,
		)
		.bind(JSON.stringify(names))
		.all<{ type: string; name: string; tbl_name: string; sql: string }>();
	const declared = results.map((row) => {
		const head =
			row.type === "table"
				? new RegExp(`^CREATE TABLE\\s+"?${row.name}"?`, "i")
				: new RegExp(`^CREATE (UNIQUE )?INDEX\\s+"?${row.name}"?\\s+ON\\s+"?${row.tbl_name}"?`, "i");
		const sql = row.sql.replace(head, (_, unique: string | undefined) =>
			row.type === "table"
				? `CREATE TABLE ${to.shadow}${row.name}`
				: `CREATE ${unique ?? ""}INDEX ${to.shadow}${row.name} ON ${to.shadow}${row.tbl_name}`,
		);
		if (sql === row.sql) throw new Error(`cannot declare a shadow of ${row.name}`);
		return sql;
	});
	if (results.filter((row) => row.type === "table").length !== names.length)
		throw new Error(`${stream.name} derives a table its database lacks`);
	await db.batch([
		...names.map((name) => db.prepare(`DROP TABLE IF EXISTS ${to.shadow}${name}`)),
		...declared.map((sql) => db.prepare(sql)),
		db.prepare("DELETE FROM raw_skipped WHERE stream = ?").bind(to.cursor),
		moving(db, to.cursor, prefix(stream)),
	]);
}

/**
 * Replaces the rows of `stream`'s views with its shadow tables', which hold its log through `built`, and drops them,
 * in one batch, so no reader sees the views between. It runs only while the views' cursor still stands at `at`, with
 * no entry past either, and leaves it there; null when they have none, which this then sets. False when a cursor
 * moved first, which leaves everything as it was. It throws, writing nothing, when it would lose an entry the views
 * hold, as `kept` says: the same batch checks, since another rebuild may refill the shadows at any time before it.
 */
async function swap(env: Env, stream: Stream, to: Target, built: string, at: string | null): Promise<boolean> {
	const db = dbOf(env, stream);
	const declared = await db.batch<{ name: string }>(
		stream.tables.flatMap((table) =>
			[to.shadow, ""].map((prefix) => db.prepare(`SELECT name FROM pragma_table_info('${prefix}${table.name}')`)),
		),
	);
	const named = (i: number) => (declared[i]?.results ?? []).map((row) => row.name).join(", ");
	// A table the stream holds whole is emptied with no WHERE, and one whose columns are the shadow's is filled with
	// `SELECT *`: SQLite's truncate and transfer optimizations, which clear and copy an emptied table's pages instead of
	// a row and its every index entry at a time. One a migration added a column to while the rebuild ran is copied by
	// name, so the column takes its default.
	const replace = (table: Table, i: number) => {
		const shadow = named(2 * i);
		return [
			table.where === undefined
				? db.prepare(`DELETE FROM ${table.name}`)
				: db.prepare(`DELETE FROM ${table.name} WHERE ${table.where.sql}`).bind(...table.where.bind),
			db.prepare(
				shadow === named(2 * i + 1)
					? `INSERT INTO ${table.name} SELECT * FROM ${to.shadow}${table.name}`
					: `INSERT INTO ${table.name} (${shadow}) SELECT ${shadow} FROM ${to.shadow}${table.name}`,
			),
			db.prepare(`DROP TABLE ${to.shadow}${table.name}`),
		];
	};
	try {
		await db.batch([
			standing(db, own(stream), at),
			standing(db, to.cursor, built),
			...(at === null ? [] : [keeping(db, stream, to)]),
			...stream.tables.flatMap(replace),
			...(stream.swapped?.(on(env, stream)) ?? []),
			db.prepare("DELETE FROM raw_skipped WHERE stream = ?").bind(own(stream)),
			db.prepare("UPDATE raw_skipped SET stream = ?1 WHERE stream = ?2").bind(own(stream), to.cursor),
			db.prepare("DELETE FROM raw_cursors WHERE stream = ?").bind(to.cursor),
			...(at === null ? [moving(db, own(stream), built)] : []),
		]);
		return true;
	} catch (err) {
		if ((await cursor(db, own(stream))) !== at || (await cursor(db, to.cursor)) !== built) return false;
		if (at !== null) await kept(db, stream, to);
		throw err;
	}
}

/** The entries the shadows of cursor ?1 skipped that the views of stream ?2 derived. */
const LOST = `SELECT key, error FROM raw_skipped WHERE stream = ?1
	AND key NOT IN (SELECT key FROM raw_skipped WHERE stream = ?2)`;

/** The statement that aborts its batch when swapping `stream`'s shadow tables in would lose an entry, as `kept` says. */
const keeping = (db: Database, stream: Stream, to: Target) =>
	db
		.prepare(`INSERT INTO raw_cursors (stream, key) SELECT NULL, NULL WHERE EXISTS (${LOST})`)
		.bind(to.cursor, own(stream));

/**
 * Throws when swapping `stream`'s shadow tables in would lose an entry its views hold: one they derived that the
 * shadows skipped, as after a change to what derives. Whoever means the loss says so in D1 first, by naming the
 * entry in `raw_skipped` under the stream.
 */
async function kept(db: Database, stream: Stream, to: Target): Promise<void> {
	const skipped = await db
		.prepare(`${LOST} ORDER BY key`)
		.bind(to.cursor, own(stream))
		.all<{ key: string; error: string }>();
	const first = skipped.results[0];
	if (first)
		throw new Error(
			`${skipped.results.length} entries the views hold no longer derive, so they are left as they were: ${first.key}: ${first.error}`,
		);
}

/**
 * Derives `stream`'s views again from its whole log, and returns how many entries it derived and how many of the
 * log's it skipped. It fills shadow tables, while the views go on following the log as ever, and swaps their rows in
 * at once when both hold the whole log. So a reader of the views sees the rows from before or the rows from after,
 * never part, and one cut short, or that fails, leaves the views as they were. It fails, before it swaps, when the swap
 * would lose an entry the views hold, as `kept` says; `raw_skipped` names each entry it skipped under the
 * shadows' cursor until the next rebuild. A rebuild that starts while another runs starts its tables over: both then fill
 * them, and either swaps.
 */
export async function rebuild(env: Env, stream: Stream): Promise<{ entries: number; skipped: number }> {
	await seed(env, stream);
	const to = shadows(stream);
	await shadow(env, stream, to);
	let entries = 0;
	for (;;) {
		// The views first: whatever they hold by then, the shadows are then seen to hold too, or an append came between.
		const held = await follow(env, stream, views(stream));
		const built = await follow(env, stream, to);
		// Another rebuild swapped these in.
		if (built === null) break;
		entries += built.entries;
		if (held !== null && built.key > held.key) continue;
		if (await swap(env, stream, to, built.key, held?.key ?? null)) {
			// The swap may have changed any row of the views, which no open page has read.
			await notify(env, null);
			break;
		}
	}
	const skipped = await dbOf(env, stream)
		.prepare("SELECT COUNT(*) AS n FROM raw_skipped WHERE stream = ?")
		.bind(own(stream))
		.first<{ n: number }>();
	return { entries, skipped: skipped?.n ?? 0 };
}

/** What a `Writer` keeps in its object's storage, under its name, while the views may lack an entry of the log. */
const OWED = "owed";

/** Where a `Writer` last saw its stream's views stand, at the end of the log, under its name: in D1, or in its object. */
const AT = (stream: Stream) => (stream.db === undefined ? "at" : "at:object");

/**
 * A log as an object that appends to it holds it, with its views. That object reads the views between its appends, so
 * each of its operations starts with `settle`, and the views then hold the whole log as far as its own entries go: an
 * entry is never derived after a decision made without it. Two objects may append to one log when neither decides
 * anything from the rows the other's entries derive. What is owed is noted in the object's storage, so it outlives the
 * object and costs an operation that owes nothing no request.
 */
export class Writer {
	readonly #env: Env;
	readonly #storage: DurableObjectStorage;
	readonly #stream: Stream;
	readonly #name: string;

	/** The writer of `stream`'s log, noting what it owes under `name` in `storage`, so one object may hold several. */
	constructor(env: Env, storage: DurableObjectStorage, stream: Stream, name = "raw") {
		this.#env = env;
		this.#storage = storage;
		this.#stream = stream;
		this.#name = name;
	}

	/** The storage key under which this writer notes what it owes. */
	get #owed(): string {
		return `${this.#name}:${OWED}`;
	}

	/** The storage key under which this writer notes where it last saw the views stand. */
	get #at(): string {
		return `${this.#name}:${AT(this.#stream)}`;
	}

	/**
	 * Appends `entry` and derives it, after any entry the views lack. One whose rows the views would refuse throws and is
	 * not appended. One that is kept but fails to derive is owed to `settle`; one a replay skips, which no retry would
	 * derive, throws, so its caller never goes on without its rows.
	 */
	async write(entry: Entry): Promise<void> {
		const stream = this.#stream;
		const refused = await refusal(this.#env, stream, entry);
		if (refused !== null) throw new Error(`${stream.name} takes no ${entry.kind} that does not derive: ${refused}`);
		await this.#storage.put(this.#owed, true);
		const key = await append(this.#env, stream, entry);
		await this.replay();
		// Any replay may have skipped it, a scheduled one included, so the durable record decides.
		const lost = await dbOf(this.#env, stream)
			.prepare("SELECT 1 AS n FROM raw_skipped WHERE stream = ? AND key = ?")
			.bind(own(stream), key)
			.first();
		if (lost !== null) throw new Error(`${key} does not derive, as raw_skipped says`);
	}

	/**
	 * Derives what a failed write left owed, once the append it left open is decided: a put still in flight would
	 * otherwise land behind the replay, and the reads that follow would decide without its entry.
	 */
	async settle(): Promise<void> {
		if ((await this.#storage.get<boolean>(this.#owed)) === true) {
			await stub(this.#env, this.#stream).resolve();
			await this.replay();
			return;
		}
		// Views this object never replayed, as ones that moved out of D1, may not have been built yet: whatever reads them
		// next would find them empty.
		if ((await this.#storage.get<string>(this.#at)) === undefined) await this.replay();
	}

	/**
	 * Derives every entry past the views' cursor, wherever it stands: also what first copies in the rows from before the
	 * log, what brings the views forward once their database is restored from an older copy, and what first builds views
	 * that have no cursor, as ones that moved out of D1, from the whole log, none of which is noted here. Where they then
	 * stand.
	 */
	async replay(): Promise<Replayed> {
		const stream = this.#stream;
		const seen = await this.#storage.get<string>(this.#at);
		// The views standing elsewhere than this object last saw them, as once D1 is restored from an older copy, may lack
		// the rows of a seed no replay reaches. Not knowing where they stood, as after a rebuild that failed midway, checks
		// too.
		if (seen === undefined || (await cursor(dbOf(this.#env, stream), own(stream))) !== seen)
			await restored(this.#env, stream);
		const done = await replay(this.#env, stream);
		await this.#storage.put(this.#at, done.key);
		await this.#storage.delete(this.#owed);
		return done;
	}

	/**
	 * The results of `statements` read from the views while they hold the whole log, for deciding what to append. The
	 * views' cursor is read in the same batch, so this costs no request beyond the reads; when it stands elsewhere than
	 * this object last saw it, as once D1 is restored from an older copy, the views replay first.
	 */
	async read<T>(statements: Prepared[]): Promise<T[][]> {
		for (;;) {
			const seen = await this.#storage.get<string>(this.#at);
			const found = seen === undefined ? null : await reading<T>(this.#env, this.#stream, seen, statements);
			if (found !== null) return found;
			await this.replay();
		}
	}

	/** Derives the views again from the whole log, as `rebuild` does: how many entries it derived, and skipped. */
	async rebuild(): Promise<{ entries: number; skipped: number }> {
		// It may set the views' cursor, so this object notes where it then stands, or `read` asks again if it fails.
		await this.#storage.delete(this.#at);
		const rebuilt = await rebuild(this.#env, this.#stream);
		const now = await cursor(dbOf(this.#env, this.#stream), own(this.#stream));
		if (now !== null) await this.#storage.put(this.#at, now);
		return rebuilt;
	}
}

/** The streams with a log, by name. */
export async function streams(env: Env, under: string): Promise<string[]> {
	const names: string[] = [];
	for (let cursor: string | undefined; ; ) {
		const listed = await env.RAW.list({ prefix: `log/${under}`, delimiter: "/", cursor });
		names.push(...listed.delimitedPrefixes.map((p) => p.slice("log/".length, -1)));
		if (!listed.truncated) return names;
		cursor = listed.cursor;
	}
}

/** A session whose transcript a person sent. */
export interface Transcript {
	/** The GitHub id of the person who sent it. */
	sender: number;
	harness: string;
	session: string;
}

const transcripts = (sender: number) => `transcripts/${sender}/`;

/** Where a session's transcript is kept: under its sender, so withdrawing their permission finds every one. */
export const transcriptKey = (of: Transcript) =>
	`${transcripts(of.sender)}${encodeURIComponent(of.harness)}/${encodeURIComponent(of.session)}.gz`;

/** What a transcript was uploaded under, which a maintainer's read must still match. */
export interface Bound {
	/** The repository its session's record named. */
	repository: number;
	/** When its sender last agreed to store transcripts, which a later agreement replaces. */
	agreed: number;
}

/** Keeps a session's gzipped transcript as sent, with what it was uploaded under, replacing an earlier copy of it. */
export async function putTranscript(
	env: Env,
	of: Transcript,
	gzip: ArrayBuffer | ReadableStream,
	bound: Bound,
): Promise<void> {
	await env.RAW.put(transcriptKey(of), gzip, {
		httpMetadata: { contentType: "application/gzip" },
		customMetadata: { repository: String(bound.repository), agreed: String(bound.agreed) },
	});
}

/** Whether any transcript a person sent is kept. */
export async function hasTranscripts(env: Env, sender: number): Promise<boolean> {
	return (await env.RAW.list({ prefix: transcripts(sender), limit: 1 })).objects.length > 0;
}

/** Deletes every transcript a person sent, as when they withdraw permission, and returns how many. */
export async function withdraw(env: Env, sender: number): Promise<number> {
	let deleted = 0;
	for (;;) {
		// From the start each time: a delete moves what a cursor would point past.
		const listed = await env.RAW.list({ prefix: transcripts(sender) });
		if (listed.objects.length === 0) return deleted;
		await env.RAW.delete(listed.objects.map((object) => object.key));
		deleted += listed.objects.length;
	}
}
