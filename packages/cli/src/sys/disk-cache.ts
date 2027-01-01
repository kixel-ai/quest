// Entries kept on disk by an opaque key, private to their user and bounded by size, shared by concurrent processes.

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openSqliteCaches } from "./sqlite-caches";
import { LockTimeout, lockedSync, shared } from "./state-io";

/** The fixed aside path for a legacy cache directory moved before SQLite initialization. */
function sqliteLegacyAside(path: string): string {
	return `${path}.removing`;
}

/** Remove legacy cache directories left after a process was interrupted during migration. */
export function removeSqliteLegacyAsides(env: NodeJS.ProcessEnv = process.env): void {
	const root = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest");
	let names: string[];
	try {
		names = readdirSync(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const suffix = sqliteLegacyAside("");
	for (const name of names) {
		if (!name.endsWith(suffix)) continue;
		const lock = join(root, `${name.slice(0, -suffix.length)}.sqlite.init`);
		try {
			lockedSync(lock, "the SQLite cache", () => rmSync(join(root, name), { recursive: true, force: true }), {
				timeoutMs: 0,
			});
		} catch (error) {
			if (!(error instanceof LockTimeout)) throw error; // An active migration cleans up its own aside.
		}
	}
}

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
	/** The file it opened, or the one that file replaced, so recovery never removes a database another process made. */
	identity: { dev: number; ino: number };
	get: (key: string) => T | undefined;
	set: (key: string, entry: T) => void;
}

/** The tables' layout. A database of any other version is emptied, since it only caches. */
const SCHEMA_VERSION = 1;

/** Wait up to five seconds for another connection's lock. */
const WAIT = "PRAGMA busy_timeout = 5000";

/** How stale a read entry's `accessed_at` may grow, so a hot entry costs its readers one write a minute, not one each. */
const TOUCH_INTERVAL = 60_000;

/**
 * A bounded SQLite cache of JSON entries, whose database every quest process on the host shares. A read takes no write
 * lock, so WAL lets any number run beside each other and one writer; SQLite's busy timeout orders the writers. Only
 * creating or replacing the database takes the `.init` lock. A damaged database that Windows will not remove, since
 * another process has it open, leaves this process without a cache.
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
	let abandoned = false;
	let warnedContention = false;
	const legacyAside = legacyPath === undefined ? undefined : sqliteLegacyAside(legacyPath);
	const corrupt = (error: unknown) =>
		/malformed|not a database|database disk image/i.test(error instanceof Error ? error.message : String(error));
	const replaced = (error: unknown) =>
		["SQLITE_IOERR_VNODE", "SQLITE_READONLY_DBMOVED"].includes(String((error as { code?: unknown }).code));
	const busy = (error: unknown) => String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY");
	const contention = (error: unknown) => busy(error) || error instanceof LockTimeout;
	const warnContention = () => {
		if (warnedContention) return;
		warnedContention = true;
		process.stderr.write("quest: SQLite cache is busy, so this cache is skipped\n");
	};
	const initLocked = <R>(action: () => R): R => lockedSync(`${databasePath}.init`, "the SQLite cache", action);
	const close = () => {
		const current = operations;
		operations = undefined;
		openSqliteCaches.delete(close);
		current?.database.close();
	};
	const discard = () => {
		try {
			for (const suffix of ["-wal", "-shm", ""]) rmSync(`${databasePath}${suffix}`, { force: true });
		} catch (error) {
			// EBUSY names a file in use on any system; Windows also answers with other codes.
			abandoned = (error as NodeJS.ErrnoException).code === "EBUSY" || shared(error);
			throw error;
		}
	};
	const identify = () => {
		const { dev, ino } = statSync(databasePath);
		return { dev, ino };
	};
	const wal = (database: Database) =>
		database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
	const upToDate = (database: Database) =>
		database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version === SCHEMA_VERSION;
	const connect = (create: boolean): Database => {
		const database = new Database(databasePath, { readwrite: true, create });
		try {
			database.run(WAIT);
			database.run("PRAGMA synchronous = NORMAL");
			return database;
		} catch (error) {
			database.close();
			throw error;
		}
	};
	/** The database another process already set up, or undefined when it needs creating, upgrading, or recovery. */
	const openReady = (): SqliteOperations<T> | undefined => {
		let database: Database | undefined;
		try {
			const identity = identify();
			database = connect(false);
			if (wal(database) && upToDate(database)) return prepare(database, identity);
		} catch {
			// Creating it under the lock meets whatever failed here again, and says so.
		}
		database?.close();
		return undefined;
	};
	const create = (): SqliteOperations<T> => {
		chmodSync(dirname(databasePath), 0o700);
		const database = connect(true);
		try {
			chmodSync(databasePath, 0o600);
			// A filesystem without shared memory keeps its old mode, and its entries: only the version empties it.
			if (!wal(database)) database.run("PRAGMA journal_mode = WAL");
			if (!upToDate(database)) {
				// In one transaction, so a process killed midway leaves no version on a partial schema.
				database
					.transaction(() => {
						database.run("DROP TABLE IF EXISTS entries");
						database.run("DROP TABLE IF EXISTS cache_meta");
						database.run(`
						CREATE TABLE entries (
							key TEXT PRIMARY KEY,
							value TEXT NOT NULL,
							accessed_at INTEGER NOT NULL,
							size_bytes INTEGER NOT NULL
						)
					`);
						database.run("CREATE INDEX entries_accessed_at ON entries(accessed_at)");
						database.run(
							"CREATE TABLE cache_meta (id INTEGER PRIMARY KEY CHECK (id = 1), total_bytes INTEGER NOT NULL)",
						);
						database.run("INSERT INTO cache_meta (id, total_bytes) VALUES (1, 0)");
						database.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
					})
					.immediate();
			}
			return prepare(database, identify());
		} catch (error) {
			database.close();
			throw error;
		}
	};
	const prepare = (database: Database, identity: SqliteOperations<T>["identity"]): SqliteOperations<T> => {
		const read = database.query<Omit<SqliteEntry, "key">, [string]>(
			"SELECT value, accessed_at, size_bytes FROM entries WHERE key = ?",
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
		const decode = (value: string): T | undefined => {
			try {
				return parse(JSON.parse(value));
			} catch {
				return undefined;
			}
		};
		const removeDamaged = database.transaction((key: string, value: string): void => {
			const row = read.get(key);
			// Another process may have replaced it since the read.
			if (row === null || row.value !== value) return;
			remove.run(key);
			adjust.run(-row.size_bytes);
		}).immediate;
		const get = (key: string): T | undefined => {
			const row = read.get(key);
			if (row === null) return undefined;
			const entry = decode(row.value);
			if (entry === undefined) {
				try {
					removeDamaged(key, row.value);
				} catch (error) {
					if (!busy(error)) throw error;
				}
				return undefined;
			}
			const now = Date.now();
			// A clock set back must not leave an entry the newest for good.
			if (Math.abs(now - row.accessed_at) >= TOUCH_INTERVAL) {
				// Never wait for a writer: the entry is good either way, and a later read can note its use.
				database.run("PRAGMA busy_timeout = 0");
				try {
					touch.run(now, key);
				} catch (error) {
					if (!busy(error)) throw error;
				} finally {
					database.run(WAIT);
				}
			}
			return entry;
		};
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
		return { database, identity, get, set };
	};
	const open = (): SqliteOperations<T> => {
		if (operations !== undefined) {
			// Linux keeps the old inode writable even after another process replaces the cache.
			const current = statSync(databasePath, { throwIfNoEntry: false });
			if (current && current.dev === operations.identity.dev && current.ino === operations.identity.ino)
				return operations;
			close();
		}
		operations = legacyAside && existsSync(legacyAside) ? undefined : openReady();
		if (operations === undefined) {
			mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
			operations = initLocked(() => {
				if (legacyPath !== undefined && legacyAside !== undefined) {
					rmSync(legacyAside, { recursive: true, force: true });
					try {
						renameSync(legacyPath, legacyAside);
						rmSync(legacyAside, { recursive: true, force: true });
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
				}

				try {
					return create();
				} catch (error) {
					if (!corrupt(error)) throw error;
					discard();
					return create();
				}
			});
		}
		openSqliteCaches.add(close);
		return operations;
	};
	/** Remove the damaged database this process has open, unless another process already did, so the next open makes one. */
	const recover = () =>
		initLocked(() => {
			const damaged = operations?.identity;
			close();
			let current: SqliteOperations<T>["identity"];
			try {
				current = identify();
			} catch {
				return;
			}
			if (current.dev === damaged?.dev && current.ino === damaged.ino) discard();
		});
	/** `action`'s result, retried once on a fresh database when this one is damaged; undefined once there is no cache. */
	const run = <R>(action: (operations: SqliteOperations<T>) => R): R | undefined => {
		for (let recovered = false; !abandoned; recovered = true) {
			try {
				return action(open());
			} catch (error) {
				if (abandoned) break;
				if (recovered) throw error;
				if (replaced(error)) {
					close();
					continue;
				}
				if (!corrupt(error)) throw error;
			}
			try {
				recover();
			} catch (error) {
				if (!abandoned) throw error;
			}
		}
		return undefined;
	};
	return {
		async get(key) {
			const validKey = keyPath(key);
			try {
				return run((cache) => cache.get(validKey));
			} catch (error) {
				if (!contention(error)) throw error;
				if (error instanceof LockTimeout) abandoned = true;
				warnContention();
				return undefined;
			}
		},
		async set(key, entry) {
			const validKey = keyPath(key);
			try {
				run((cache) => cache.set(validKey, entry));
			} catch (error) {
				// A cache write is an optimization. Another quest process may hold the database lock longer than the
				// busy timeout, in which case the task itself must still report its real result.
				if (!contention(error)) throw error;
				if (error instanceof LockTimeout) abandoned = true;
				warnContention();
			}
		},
		close,
	};
}
