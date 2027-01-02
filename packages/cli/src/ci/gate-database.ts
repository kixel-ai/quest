// Both gate databases use the same file lifecycle. Only the ledger needs PID namespace isolation.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, renameSync, statSync } from "node:fs";
import { openSqliteCaches } from "../sys/sqlite-caches";
import { lockedSync } from "../sys/state-io";

const codeOf = (error: unknown) => String((error as { code?: unknown }).code);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const corrupt = (error: unknown) => /^SQLITE_(CORRUPT|NOTADB)/.test(codeOf(error));
const busy = (error: unknown) => /^SQLITE_BUSY(?:_|$)/.test(codeOf(error));
/** Whether the open file is no longer the one at its path. */
const replaced = (error: unknown) => ["SQLITE_IOERR_VNODE", "SQLITE_READONLY_DBMOVED"].includes(codeOf(error));

/** Per-attempt SQLite busy wait, short enough for `run()` to retry with jitter without hiding a long lock. */
const BUSY_TIMEOUT_MS = 500;
/** Total wall-clock retry budget for transient SQLite contention before failing loudly. */
const BUSY_BUDGET_MS = 5_000;
const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Bounded jittered retry delay in milliseconds for transient SQLite contention. */
export function busyBackoff(attempt: number, random = Math.random): number {
	const base = Math.min(200, 10 * 2 ** Math.min(attempt, 5));
	return Math.max(1, Math.round(base * (0.5 + random())));
}

/** A private WAL database, opened on first use and reopened if another process replaces it. */
export abstract class GateDatabase {
	#open: { database: Database; identity: string } | undefined;

	constructor(
		readonly path: string,
		private readonly version: number,
		private readonly name: string,
		private readonly schema: string,
		readonly now: () => number = Date.now,
	) {}

	close = (): void => {
		this.beforeClose?.();
		this.#disconnect();
	};

	protected beforeClose?(): void;

	#disconnect = (): void => {
		openSqliteCaches.delete(this.close);
		const open = this.#open;
		this.#open = undefined;
		open?.database.close();
	};

	/**
	 * `action`'s result, retrying bounded jittered backoff on transient `SQLITE_BUSY*` contention,
	 * and once on a new connection when the file was moved or damaged and set aside.
	 */
	protected run<T>(action: (database: Database) => T): T {
		const deadline = performance.now() + BUSY_BUDGET_MS;
		let attempt = 0;
		let recovered = false;
		for (;;) {
			try {
				return action(this.#connect());
			} catch (error) {
				if (!recovered && corrupt(error)) {
					recovered = true;
					this.#quarantine(error);
					continue;
				}
				if (!recovered && replaced(error)) {
					recovered = true;
					this.#disconnect();
					continue;
				}
				if (busy(error)) {
					const remaining = deadline - performance.now();
					if (remaining > 0) {
						pause(Math.min(remaining, busyBackoff(attempt++)));
						continue;
					}
				}
				throw error;
			}
		}
	}

	#identify(): string | undefined {
		const stat = statSync(this.path, { throwIfNoEntry: false });
		return stat && `${stat.dev}:${stat.ino}`;
	}

	#connect(): Database {
		if (this.#open !== undefined) {
			if (this.#identify() === this.#open.identity) return this.#open.database;
			// Someone removed or replaced the file, which this connection alone would still write to.
			this.#disconnect();
		}
		let database = existsSync(this.path) ? this.#prepare() : undefined;
		database ??= lockedSync(`${this.path}.init`, `the gate's ${this.name}`, () => this.#prepare(true)!);
		this.#open = { database, identity: this.#identify() ?? "" };
		openSqliteCaches.add(this.close);
		return database;
	}

	/** The database, or undefined when it still needs `create`, which the `.init` lock guards. */
	#prepare(create = false): Database | undefined {
		let database: Database;
		try {
			database = new Database(this.path, { readwrite: true, create });
		} catch (error) {
			if (!create && codeOf(error).startsWith("SQLITE_CANTOPEN")) return undefined; // Set aside since.
			throw error;
		}
		try {
			database.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
			database.run("PRAGMA synchronous = NORMAL");
			const version = database.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
			if (version === this.version) return database;
			if (version !== 0) throw new Error(`${this.path} holds version ${version}, not ${this.version}`);
			if (!create) {
				database.close();
				return undefined;
			}
			chmodSync(this.path, 0o600);
			database.run("PRAGMA journal_mode = WAL");
			database
				.transaction(() => {
					database.run(this.schema);
					database.run(`PRAGMA user_version = ${this.version}`);
				})
				.immediate();
			return database;
		} catch (error) {
			database.close();
			throw error;
		}
	}

	/** Set the damaged database aside, unless another process already did, so the next connection makes a new one. */
	#quarantine(error: unknown): void {
		// One that never opened is whatever is at the path now.
		const damaged = this.#open?.identity ?? this.#identify();
		this.#disconnect();
		lockedSync(`${this.path}.init`, `the gate's ${this.name}`, () => {
			if (damaged === undefined || this.#identify() !== damaged) return;
			const aside = `${this.path}.${new Date(this.now()).toISOString().replaceAll(":", "")}.corrupt`;
			// The database first: a new one beside the old log would replay it.
			for (const suffix of ["", "-wal", "-shm"])
				if (existsSync(this.path + suffix)) renameSync(this.path + suffix, aside + suffix);
			process.stderr.write(`quest gate: moved the damaged ${this.name} to ${aside} (${message(error)})\n`);
		});
	}
}
