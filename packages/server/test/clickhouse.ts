// A throwaway ClickHouse server for one test file: its own directory and port, the `clickhouse` on PATH (the dev
// shell's), stopped and removed afterwards.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onProcessEnd } from "@kixel-ai/quest-test-support/teardown";
import { DATABASE, migrate, READONLY_USER } from "../src/migrate";
import { type Connection, exec } from "../src/shared/clickhouse";

/** A running server, and how to stop it. */
export interface TestServer {
	admin: Omit<Connection, "database">;
	/** Run a setup step, naming it and the server's latest log on stderr if it outlasts {@link SLOW}. */
	phase<T>(name: string, work: () => Promise<T>): Promise<T>;
	stop(): Promise<void>;
}

/** How long a setup step runs before it is reported, well within the suites' 60s hook timeout. */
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

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	if (address === null || typeof address === "string") throw new Error("no port was assigned");
	return address.port;
}

/** Start a server, resolving once it logs that it accepts connections. */
export async function startClickHouse(): Promise<TestServer> {
	// The server, which inherits this environment, resolves the local time zone against TZDIR, falling back to
	// /usr/share/zoneinfo, which NixOS lacks.
	if (!process.env.TZDIR) throw new Error("TZDIR is not set (the dev shell sets it to its tzdata)");
	const dir = mkdtempSync(join(tmpdir(), "quest-clickhouse-"));
	const port = await freePort();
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
			`http_port: ${port}`,
			"mark_cache_size: 67108864",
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
			// Buffered writers still explicitly request async_insert=1.
			"    async_insert: 0",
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
	await phase(
		"start",
		tail,
		() =>
			new Promise<void>((resolve, reject) => {
				child.once("error", (error) => {
					remove();
					reject(new Error(`clickhouse did not start (the dev shell provides it): ${error.message}`));
				});
				// On close, once the streams are read, so the error carries the whole log.
				child.once("close", (code) => reject(new Error(`clickhouse exited with ${code} before it was ready:\n${log}`)));
				// The console log goes to stderr. Both streams are read to the end, so a full pipe never blocks the server.
				const read = (chunk: Buffer) => {
					log += chunk.toString();
					if (log.includes("Ready for connections")) resolve();
					if (log.length > 1_000_000) log = log.slice(-100_000);
				};
				child.stderr.on("data", read);
				child.stdout.on("data", read);
			}),
	);
	let stopped: Promise<void> | undefined;
	return {
		admin: { url: `http://127.0.0.1:${port}`, user: "default", password: "" },
		phase: (name, work) => phase(name, tail, work),
		stop: () =>
			(stopped ??= (async () => {
				// A throwaway server needs no graceful shutdown, which waits out idle keep-alive connections.
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
				await exited;
			})()),
	};
}

/** Connections to the process-wide migrated ClickHouse server shared by non-DDL-mutating test files. */
export interface SharedClickHouse {
	admin: Omit<Connection, "database">;
	db: Connection;
	reader: Connection;
}

const SHARED_READER_PASSWORD = "reader-secret";

async function startShared(): Promise<SharedClickHouse> {
	const server = await startClickHouse();
	try {
		const db: Connection = { ...server.admin, database: DATABASE };
		await server.phase("migrate", async () => {
			await migrate(server.admin, SHARED_READER_PASSWORD);
			// These suites check results, and a busy host can stretch any query past production's wall-clock limit, which
			// tests/e2e/schema.test.ts asserts on its own server.
			await exec(db, "ALTER SETTINGS PROFILE quest_reader MODIFY SETTINGS max_execution_time = 0 CONST");
		});
		onProcessEnd(server.stop);
		return {
			admin: server.admin,
			db,
			reader: { ...db, user: READONLY_USER, password: SHARED_READER_PASSWORD },
		};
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
		await exec(connections.db, `TRUNCATE ALL TABLES FROM ${DATABASE}`);
		await exec(connections.db, "SYSTEM DROP QUERY CACHE");
		return connections;
	};
}

/** One migrated server per process, with clean tables and query cache for each subsequent file. */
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
