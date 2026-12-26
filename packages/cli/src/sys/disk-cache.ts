// Entries kept on disk by an opaque key, private to their user and bounded by size, shared by concurrent processes.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A store of `T` by a hex SHA-256 key. */
export interface DiskCache<T> {
	get(key: string): Promise<T | undefined>;
	set(key: string, entry: T): Promise<void>;
}

interface SqliteEntry {
	key: string;
	value: string;
	accessed_at: number;
	size_bytes: number;
}

/**
 * A bounded SQLite cache of JSON entries. The database is shared by every
 * quest process on the host, so WAL and SQLite's busy timeout serialize the
 * short lookup, touch, and eviction transactions without directory scans.
 */
export function sqliteCache<T>(
	databasePath: string,
	parse: (value: unknown) => T | undefined,
	limit: number,
): DiskCache<T> {
	mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
	const database = new Database(databasePath);
	database.run("PRAGMA busy_timeout = 5000");
	database.run("PRAGMA journal_mode = WAL");
	database.run("PRAGMA synchronous = NORMAL");
	database.run(`
		CREATE TABLE IF NOT EXISTS entries (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
			accessed_at INTEGER NOT NULL,
			size_bytes INTEGER NOT NULL
		)
	`);
	database.run("CREATE INDEX IF NOT EXISTS entries_accessed_at ON entries(accessed_at)");
	const read = database.query<Pick<SqliteEntry, "value">, [string]>("SELECT value FROM entries WHERE key = ?");
	const remove = database.query("DELETE FROM entries WHERE key = ?");
	const touch = database.query("UPDATE entries SET accessed_at = ? WHERE key = ?");
	const write = database.query(`
		INSERT INTO entries (key, value, accessed_at, size_bytes) VALUES (?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, accessed_at = excluded.accessed_at, size_bytes = excluded.size_bytes
	`);
	const total = database.query<{ total: number }, []>("SELECT COALESCE(SUM(size_bytes), 0) AS total FROM entries");
	const oldest = database.query<Pick<SqliteEntry, "key" | "size_bytes">, []>(
		"SELECT key, size_bytes FROM entries ORDER BY accessed_at ASC, key ASC LIMIT 64",
	);

	const get = database.transaction((key: string): T | undefined => {
		const row = read.get(key);
		if (row === null) return undefined;
		let entry: T | undefined;
		try {
			entry = parse(JSON.parse(row.value));
		} catch {
			entry = undefined;
		}
		if (entry === undefined) {
			remove.run(key);
			return undefined;
		}
		touch.run(Date.now(), key);
		return entry;
	});

	const set = database.transaction((key: string, entry: T): void => {
		const value = JSON.stringify(entry);
		const size = Buffer.byteLength(value);
		if (size > limit / 8) return;
		const now = Date.now();
		write.run(key, value, now, size);
		let bytes = Number(total.get()?.total ?? 0);
		while (bytes > limit * 0.75) {
			const entries = oldest.all();
			if (entries.length === 0) break;
			for (const oldestEntry of entries) {
				if (bytes <= limit * 0.75) break;
				remove.run(oldestEntry.key);
				bytes -= oldestEntry.size_bytes;
			}
		}
	});

	const keyPath = (key: string) => {
		if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`invalid cache key: ${key}`);
		return key;
	};
	return {
		async get(key) {
			return get(keyPath(key));
		},
		async set(key, entry) {
			set(keyPath(key), entry);
		},
	};
}

/**
 * A {@link DiskCache} of one JSON file per entry in `directory`, which `parse` checks on read, so another version's
 * or a damaged entry is only a miss. Writes rename a finished file into place, so concurrent processes never read a
 * partial entry. Each process sums the directory on its first write, whenever its writes since would pass `limit`,
 * and after every eighth of `limit` it writes, so other processes' writes are counted too, evicting the least
 * recently used down to three quarters of `limit` once past it; one process's concurrent writes share a sum under
 * way. Concurrent writers can each pass `limit` by up to an eighth of it until the next sum; summing on every write
 * would hold it exactly, at about 100 ms a write for a full directory. An entry over an eighth of `limit` is not kept.
 */
export function diskCache<T>(directory: string, parse: (value: unknown) => T | undefined, limit: number): DiskCache<T> {
	/** The directory's size at this process's last sum, undefined before the first, and bytes written since. */
	let summed: number | undefined;
	let written = 0;
	/** The sum under way, which writes finishing meanwhile share rather than each scanning the directory again. */
	let summing: Promise<void> | undefined;
	const path = (key: string) => {
		if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`invalid cache key: ${key}`);
		return join(directory, key);
	};
	const evict = async () => {
		// Bytes written once the scan starts may be missed by it, so they stay counted for the next sum.
		const counted = written;
		const entries: { file: string; size: number; used: number }[] = [];
		for (const name of await readdir(directory)) {
			const file = join(directory, name);
			const info = await stat(file).catch(missing);
			if (info) entries.push({ file, size: info.size, used: info.mtimeMs });
		}
		let total = entries.reduce((sum, entry) => sum + entry.size, 0);
		if (total > limit) {
			entries.sort((a, b) => a.used - b.used);
			for (const entry of entries) {
				if (total <= (limit * 3) / 4) break;
				await unlink(entry.file).catch(missing);
				total -= entry.size;
			}
		}
		summed = total;
		written -= counted;
	};
	return {
		async get(key) {
			const file = path(key);
			const text = await readFile(file, "utf8").catch(missing);
			if (text === undefined) return undefined;
			let entry: T | undefined;
			try {
				entry = parse(JSON.parse(text));
			} catch {
				entry = undefined;
			}
			if (entry === undefined) {
				await unlink(file).catch(missing);
				return undefined;
			}
			const now = new Date();
			await utimes(file, now, now).catch(missing);
			return entry;
		},
		async set(key, entry) {
			const file = path(key);
			const text = JSON.stringify(entry);
			const size = Buffer.byteLength(text);
			if (size > limit / 8) return;
			await mkdir(directory, { recursive: true, mode: 0o700 });
			const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
			await writeFile(temporary, text, { mode: 0o600 });
			// Another process's eviction may take the file first, and on Windows a rename over an entry another
			// writer or reader holds open fails with EPERM, EACCES, or EBUSY; the entry is then just not kept.
			await rename(temporary, file).catch(async (error) => {
				await unlink(temporary).catch(missing);
				if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error?.code)) return;
				missing(error);
			});
			written += size;
			if (summed === undefined || summed + written > limit || written > limit / 8) {
				summing ??= evict().finally(() => {
					summing = undefined;
				});
				await summing;
			}
		},
	};
}

/** `undefined` for a file another process removed, rethrowing anything else. */
function missing(error: unknown): undefined {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
	throw error;
}
