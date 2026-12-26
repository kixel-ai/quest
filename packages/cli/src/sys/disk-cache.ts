// Entries kept on disk by an opaque key, private to their user and bounded by size, shared by concurrent processes.

import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, rmSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { lockedSync } from "./state-io";

/** A store of `T` by a hex SHA-256 key. */
export interface DiskCache<T> {
	get(key: string): Promise<T | undefined>;
	set(key: string, entry: T): Promise<void>;
	close?(): void;
}

interface SqliteEntry {
	key: string;
	value: string;
	accessed_at: number;
	size_bytes: number;
}

interface SqliteOperations<T> {
	database: Database;
	identity: { dev: number; ino: number };
	get: (key: string) => T | undefined;
	set: (key: string, entry: T) => void;
}

const openCaches = new Set<() => void>();

/** Close SQLite caches held by this process, for short-lived test hosts and explicit teardown. */
export function closeSqliteCaches(): void {
	for (const close of [...openCaches]) close();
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
	legacyPath?: string,
): DiskCache<T> {
	const keyPath = (key: string) => {
		if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`invalid cache key: ${key}`);
		return key;
	};
	let operations: SqliteOperations<T> | undefined;
	let closeCache = () => {};
	let recoverCorrupt: (() => void) | undefined;
	const corrupt = (error: unknown) =>
		/malformed|not a database|database disk image/i.test(error instanceof Error ? error.message : String(error));
	const busy = (error: unknown) =>
		/database is locked|SQLITE_BUSY/i.test(error instanceof Error ? error.message : String(error));
	const open = (): SqliteOperations<T> => {
		if (operations !== undefined) return operations;
		const initialize = (): SqliteOperations<T> => {
			mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
			chmodSync(dirname(databasePath), 0o700);
			if (legacyPath !== undefined) rmSync(legacyPath, { recursive: true, force: true });
			const database = new Database(databasePath);
			try {
				chmodSync(databasePath, 0o600);
				database.run("PRAGMA busy_timeout = 5000");
				const mode = database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
				if (mode !== "wal") database.run("PRAGMA journal_mode = WAL");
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
				database.run("CREATE INDEX IF NOT EXISTS entries_size_bytes ON entries(size_bytes)");
				database.run(
					"CREATE TABLE IF NOT EXISTS cache_meta (id INTEGER PRIMARY KEY CHECK (id = 1), total_bytes INTEGER NOT NULL)",
				);
				database.run("INSERT OR IGNORE INTO cache_meta (id, total_bytes) VALUES (1, 0)");
				if (database.query<{ changes: number }, []>("SELECT changes() AS changes").get()?.changes === 1) {
					database.run(
						"UPDATE cache_meta SET total_bytes = COALESCE((SELECT SUM(size_bytes) FROM entries), 0) WHERE id = 1",
					);
				}
				const read = database.query<Pick<SqliteEntry, "value" | "size_bytes">, [string]>(
					"SELECT value, size_bytes FROM entries WHERE key = ?",
				);
				const remove = database.query("DELETE FROM entries WHERE key = ?");
				const touch = database.query("UPDATE entries SET accessed_at = ? WHERE key = ?");
				const write = database.query(`
					INSERT INTO entries (key, value, accessed_at, size_bytes) VALUES (?, ?, ?, ?)
					ON CONFLICT(key) DO UPDATE SET value = excluded.value, accessed_at = excluded.accessed_at, size_bytes = excluded.size_bytes
				`);
				const existing = database.query<Pick<SqliteEntry, "size_bytes">, [string]>(
					"SELECT size_bytes FROM entries WHERE key = ?",
				);
				const total = database.query<{ total_bytes: number }, []>("SELECT total_bytes FROM cache_meta WHERE id = 1");
				const adjust = database.query("UPDATE cache_meta SET total_bytes = total_bytes + ? WHERE id = 1");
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
						adjust.run(-row.size_bytes);
						return undefined;
					}
					touch.run(Date.now(), key);
					return entry;
				}).immediate;
				const set = database.transaction((key: string, entry: T): void => {
					const value = JSON.stringify(entry);
					const size = Buffer.byteLength(value);
					if (size > limit / 8) return;
					const previous = existing.get(key)?.size_bytes ?? 0;
					write.run(key, value, Date.now(), size);
					adjust.run(size - previous);
					let bytes = Number(total.get()?.total_bytes ?? 0);
					while (bytes > limit) {
						const entries = oldest.all();
						if (entries.length === 0) break;
						for (const oldestEntry of entries) {
							if (bytes <= limit * 0.75) break;
							remove.run(oldestEntry.key);
							adjust.run(-oldestEntry.size_bytes);
							bytes -= oldestEntry.size_bytes;
						}
					}
				}).immediate;
				const { dev, ino } = statSync(databasePath);
				return { database, identity: { dev, ino }, get, set };
			} catch (error) {
				database.close();
				throw error;
			}
		};
		try {
			mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
			try {
				operations = initialize();
			} catch (error) {
				if (!corrupt(error) && !busy(error)) throw error;
				operations = lockedSync(`${databasePath}.init`, "the SQLite cache", () => {
					try {
						return initialize();
					} catch (error) {
						if (!corrupt(error)) throw error;
						rmSync(`${databasePath}-wal`, { force: true });
						rmSync(`${databasePath}-shm`, { force: true });
						rmSync(databasePath, { force: true });
						return initialize();
					}
				});
			}
		} catch (error) {
			operations = undefined;
			throw error;
		}
		const close = () => {
			operations?.database.close();
			openCaches.delete(close);
			operations = undefined;
		};
		closeCache = close;
		openCaches.add(close);
		recoverCorrupt = () =>
			lockedSync(`${databasePath}.init`, "the SQLite cache", () => {
				const current = operations;
				let unchanged = false;
				if (current !== undefined) {
					try {
						const { dev, ino } = statSync(databasePath);
						unchanged = dev === current.identity.dev && ino === current.identity.ino;
					} catch {
						// Another process already removed or replaced the damaged database.
					}
				}
				operations = undefined;
				try {
					current?.database.close();
				} finally {
					if (unchanged) {
						rmSync(`${databasePath}-wal`, { force: true });
						rmSync(`${databasePath}-shm`, { force: true });
						rmSync(databasePath, { force: true });
					}
				}
				operations = initialize();
			});
		return operations;
	};
	return {
		async get(key) {
			const validKey = keyPath(key);
			for (let attempt = 0; ; attempt++) {
				try {
					return open().get(validKey);
				} catch (error) {
					if (attempt > 0 || !corrupt(error)) throw error;
					recoverCorrupt!();
				}
			}
		},
		async set(key, entry) {
			const validKey = keyPath(key);
			for (let attempt = 0; ; attempt++) {
				try {
					open().set(validKey, entry);
					return;
				} catch (error) {
					if (attempt > 0 || !corrupt(error)) throw error;
					recoverCorrupt!();
				}
			}
		},
		close() {
			closeCache();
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
