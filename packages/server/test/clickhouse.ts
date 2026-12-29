// A throwaway ClickHouse server: its own directory and port, the `clickhouse` on PATH (the dev shell's), stopped and
// removed afterwards. Under test/run.ts, the run's files share one, each leasing a database of its own; a file run
// directly with `bun test` starts a private one.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onProcessEnd } from "@kixel-ai/quest-test-support/teardown";
import { applyMigrations, DATABASE, migrate, migrations, readonlyUser } from "../src/migrate";
import { type Connection, exec, rows } from "../src/shared/clickhouse";

/** A running server, and how to stop it. */
export interface TestServer {
	admin: Omit<Connection, "database">;
	/** Run a setup step, naming it and the server's latest log on stderr if it outlasts {@link SLOW}. */
	phase<T>(name: string, work: () => Promise<T>): Promise<T>;
	stop(): Promise<void>;
}

/** How long a setup step runs before it is reported, well within the suites' hook timeout. */
const SLOW = 20_000;

/** Run `work`, reporting on stderr once it outlasts {@link SLOW} and again when it ends, so a hook timeout names its step. */
async function phase<T>(name: string, log: () => string, work: () => Promise<T>): Promise<T> {
	const started = performance.now();
	let reported = false;
	const timer = setTimeout(() => {
		reported = true;
		console.error(
			`ClickHouse setup: ${name} still running after ${SLOW / 1000}s; the server's log ends:\n${log().slice(-4_000)}`,
		);
	}, SLOW);
	try {
		return await work();
	} finally {
		clearTimeout(timer);
		if (reported) console.error(`ClickHouse setup: ${name} ended after ${Math.round(performance.now() - started)}ms`);
	}
}

/** Start a server, resolving once it logs that it accepts connections. */
export async function startClickHouse(): Promise<TestServer> {
	// The server, which inherits this environment, resolves the local time zone against TZDIR, falling back to
	// /usr/share/zoneinfo, which NixOS lacks.
	if (!process.env.TZDIR) throw new Error("TZDIR is not set (the dev shell sets it to its tzdata)");
	const dir = mkdtempSync(join(tmpdir(), "quest-clickhouse-"));
	writeFileSync(
		join(dir, "config.yaml"),
		[
			"logger:",
			"  level: information",
			"  console: true",
			`path: ${dir}/data/`,
			`tmp_path: ${dir}/tmp/`,
			`user_files_path: ${dir}/files/`,
			"listen_host: 127.0.0.1",
			// The server picks its own port and logs it: one probed here could be taken before the server binds it.
			"http_port: 0",
			"mark_cache_size: 67108864",
			// Measured 2026-12-28: the parallel=6 package suite peaked at 2,540 MiB RSS per server and volume.test.ts at
			// 2,750 MiB RSS in isolation. Three concurrent servers peaked at 5,180 MiB RSS total, and a 4 GiB cap failed
			// during volume migration because ClickHouse tracked more memory than RSS, so eight GiB bounds that overhead.
			"max_server_memory_usage: 8589934592",
			"background_schedule_pool_size: 4",
			"background_fetches_pool_size: 1",
			"background_move_pool_size: 1",
			"user_directories:",
			"  users_xml:",
			"    path: users.yaml",
			"  local_directory:",
			`    path: ${dir}/access/`,
			"",
		].join("\n"),
	);
	// The admin user the server's migrations run as: DDL and access management, from loopback only. Its profile skips
	// the fsync after each table's metadata write, which a throwaway server never needs: the suites' setup makes
	// thousands, and in a disk-backed temp directory on a busy shared filesystem each waits on the journal, long enough
	// to run a file's setup past its hook timeout. It also runs each query on one thread: by
	// default a query fans out to every core, which on these tiny tables only contends, and the migrations alone then
	// spent 40s of CPU (39s of wall time on one free core) where one thread spends 3s.
	writeFileSync(
		join(dir, "users.yaml"),
		[
			"profiles:",
			"  default:",
			"    fsync_metadata: 0",
			// Each migration waits for its own ledger row, so batching only adds a flush wait per file.
			"    async_insert: 0",
			// Exercise the async path with the shortest flush wait for sequential fixture inserts.
			"    async_insert_use_adaptive_busy_timeout: 0",
			"    async_insert_busy_timeout_ms: 1",
			"    max_threads: 1",
			"users:",
			"  default:",
			'    password: ""',
			"    networks:",
			'      ip: "127.0.0.1"',
			"    profile: default",
			"    quota: default",
			"    access_management: 1",
			"quotas:",
			"  default: {}",
			"",
		].join("\n"),
	);
	const child = spawn("clickhouse", ["server", `--config-file=${join(dir, "config.yaml")}`], {
		cwd: dir,
		// No watchdog: the spawned process is the server itself, in this run's process group, so a signal to the run
		// (Ctrl-C, or the gate cancelling it) reaches it, and killing the child stops it.
		env: { ...process.env, CLICKHOUSE_WATCHDOG_ENABLE: "0" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	// The directory goes with the server, including one killed before it was ready (bun kills a timed-out hook's
	// dangling child), which no handle can stop.
	const remove = () => rmSync(dir, { recursive: true, force: true });
	const exited = new Promise<void>((resolve) =>
		child.once("exit", () => {
			remove();
			resolve();
		}),
	);
	let log = "";
	const tail = () => log;
	const url = await phase(
		"start",
		tail,
		() =>
			new Promise<string>((resolve, reject) => {
				child.once("error", (error) => {
					remove();
					reject(new Error(`clickhouse did not start (the dev shell provides it): ${error.message}`));
				});
				// On close, once the streams are read, so the error carries the whole log.
				child.once("close", (code) => reject(new Error(`clickhouse exited with ${code} before it was ready:\n${log}`)));
				// The console log goes to stderr. Both streams are read to the end, so a full pipe never blocks the server.
				const read = (chunk: Buffer) => {
					log += chunk.toString();
					if (log.includes("Ready for connections")) {
						const listening = /Listening for (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
						if (listening) resolve(listening);
						else reject(new Error(`clickhouse logged no HTTP address:\n${log}`));
					}
					if (log.length > 1_000_000) log = log.slice(-100_000);
				};
				child.stderr.on("data", read);
				child.stdout.on("data", read);
			}),
	);
	let stopped: Promise<void> | undefined;
	return {
		admin: { url, user: "default", password: "" },
		phase: (name, work) => phase(name, tail, work),
		stop: () =>
			(stopped ??= (async () => {
				// A throwaway server needs no graceful shutdown, which waits out idle keep-alive connections.
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await exited;
			})()),
	};
}

/** Connections to a migrated database, on a server other databases may share, for test files that alter no schema. */
export interface SharedClickHouse {
	admin: Omit<Connection, "database">;
	db: Connection & { database: string };
	reader: Connection;
}

const SHARED_READER_PASSWORD = "reader-secret";

const connect = (admin: Omit<Connection, "database">, database: string): SharedClickHouse => ({
	admin,
	db: { ...admin, database },
	reader: { ...admin, database, user: readonlyUser(database), password: SHARED_READER_PASSWORD },
});

async function migrateShared({ admin, db }: SharedClickHouse): Promise<void> {
	const { database } = db;
	await migrate(admin, SHARED_READER_PASSWORD, migrations(), { database });
	// These suites check results, and a busy host can stretch any query past production's wall-clock limit, which
	// tests/e2e/schema-migrate.test.ts asserts on its own server.
	await exec(db, `ALTER SETTINGS PROFILE ${database}_reader MODIFY SETTINGS max_execution_time = 0 CONST`);
	await stopRefreshes(db);
	// A row dated for one test must not expire under it once the calendar passes its year.
	await exec(db, "SYSTEM STOP TTL MERGES");
}

/**
 * Stop every scheduled refresh, which would change what a test reads midway, and wait out one underway.
 * {@link attributeSessions} and {@link refreshViews} stand in for them.
 */
export async function stopRefreshes(db: Connection): Promise<void> {
	const views = await rows<{ view: string }>(
		db,
		"SELECT view FROM system.view_refreshes WHERE database = currentDatabase()",
	);
	for (const { view } of views) {
		// The one a migration starts must finish, or health would report it cancelled.
		await exec(db, `SYSTEM WAIT VIEW ${view}`);
		await exec(db, `SYSTEM STOP VIEW ${view}`);
		await exec(db, `SYSTEM WAIT VIEW ${view}`);
	}
}

/** The views that store their rows, as readers name them, each with the table that holds them. */
const STORED = {
	ui_ingestion_health: "stream_freshness",
	ui_spend: "spend_windows",
	workflow_red_streaks: "workflow_red_streaks",
} as const;

/**
 * An empty database beside those `migrated` holds, with only the tables `list` creates: none of the views and readers
 * that {@link migrate} defines for the latest schema. The caller drops it, or stops the server.
 */
export async function schemaBefore(
	migrated: Connection & { database: string },
	database: string,
	list: ReturnType<typeof migrations>,
): Promise<Connection & { database: string }> {
	const db = { ...migrated, database };
	await exec(migrated, `CREATE DATABASE ${database}`);
	await exec(db, `CREATE TABLE schema_migrations AS ${migrated.database}.schema_migrations`);
	await applyMigrations(db, list);
	await stopRefreshes(db);
	await exec(db, "SYSTEM STOP TTL MERGES");
	return db;
}

let refreshing: Promise<void> = Promise.resolve();

/** Run the server's own refresh of each stored view `sql` reads, by default all of them, one caller at a time. */
export function refreshViews(db: Connection, sql = Object.keys(STORED).join(" ")): Promise<void> {
	const refresh = async () => {
		for (const [name, table] of Object.entries(STORED)) {
			if (!sql.includes(name)) continue;
			// A stopped view ignores a refresh.
			for (const step of ["START", "REFRESH", "WAIT", "STOP"]) await exec(db, `SYSTEM ${step} VIEW ${table}_refresh`);
		}
	};
	const turn = refreshing.then(refresh);
	refreshing = turn.catch(() => {});
	return turn;
}

/** Resolve the PRs and roles of the sessions stored so far, as the server's refresh does every minute. */
export async function attributeSessions(db: Connection): Promise<void> {
	await exec(db, "TRUNCATE TABLE session_attribution");
	await exec(
		db,
		"INSERT INTO session_attribution (harness, session, pulls, role) SELECT harness, session, pulls, role FROM v_session_attribution",
	);
}

async function clear({ db }: SharedClickHouse): Promise<void> {
	await exec(db, `TRUNCATE ALL TABLES FROM ${db.database}`);
	await exec(db, "SYSTEM DROP QUERY CACHE");
}

/** The environment variables through which test/run.ts names its server, and the directory its databases are leased in. */
export const POOL_URL = "QUEST_TEST_CLICKHOUSE_URL";
export const POOL_SLOTS = "QUEST_TEST_CLICKHOUSE_SLOTS";

/**
 * Lease the first free database on the server at `url`, migrated by its first holder and emptied for each later one.
 * `slots` holds a directory per lease. A holder that fails or dies keeps its slot, so nothing half-migrated or still
 * being written is reused; the next one takes a new slot rather than waiting.
 */
export async function lease(url: string, slots: string): Promise<{ shared: SharedClickHouse; release: () => void }> {
	let slot = 0;
	for (; ; slot++) {
		try {
			mkdirSync(join(slots, `${slot}`));
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	const shared = connect({ url, user: "default", password: "" }, `quest_slot_${slot}`);
	const ready = join(slots, `${slot}.ready`);
	await phase(
		`prepare ${shared.db.database}`,
		() => "(held by the parent run)",
		async () => {
			if (existsSync(ready)) return clear(shared);
			await migrateShared(shared);
			writeFileSync(ready, "");
		},
	);
	return { shared, release: () => rmdirSync(join(slots, `${slot}`)) };
}

async function startShared(): Promise<SharedClickHouse> {
	const url = process.env[POOL_URL];
	if (url) {
		const slots = process.env[POOL_SLOTS];
		if (!slots) throw new Error(`${POOL_URL} is set without ${POOL_SLOTS}`);
		const { shared, release } = await lease(url, slots);
		onProcessEnd(async () => release());
		return shared;
	}
	const server = await startClickHouse();
	try {
		const shared = connect(server.admin, DATABASE);
		await server.phase("migrate", () => migrateShared(shared));
		onProcessEnd(server.stop);
		return shared;
	} catch (error) {
		await server.stop();
		throw error;
	}
}

/** Keep even a failed or still-pending start so a timed-out hook cannot launch another cold migration. */
export function sharedFixture() {
	let shared: Promise<SharedClickHouse> | undefined;
	return async (): Promise<SharedClickHouse> => {
		if (!shared) {
			shared = startShared();
			return shared;
		}
		const connections = await shared;
		await clear(connections);
		return connections;
	};
}

/** One migrated database per process, with clean tables and query cache for each subsequent file. */
export const sharedClickHouse = sharedFixture();

/** Run `work` over `items` with at most `limit` in flight at once, keeping each response under the dashboard's 20s budget on loaded hosts. */
export async function concurrent<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await work(items[next++]!);
		}),
	);
}
