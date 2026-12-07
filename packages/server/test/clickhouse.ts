// A throwaway ClickHouse server for one test file: its own directory and port, the `clickhouse` on PATH (the dev
// shell's), stopped and removed afterwards.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Connection } from "../src/shared/clickhouse";

/** A running server, and how to stop it. */
export interface TestServer {
	admin: Omit<Connection, "database">;
	stop(): Promise<void>;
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
	// to run a file's setup past its hook timeout.
	writeFileSync(
		join(dir, "users.yaml"),
		[
			"profiles:",
			"  default:",
			"    fsync_metadata: 0",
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
		stdio: ["ignore", "pipe", "pipe"],
		// Its own process group: the spawned process is a watchdog, and the server it forks is killed with it.
		detached: true,
	});
	// The directory goes with the server however it ends, including a kill before it was ready (bun kills a timed-out
	// hook's dangling child), when no handle exists to stop it. On close, not exit: the forked server holds the pipes
	// and writes the directory until it is gone too.
	let closed = false;
	const remove = () => rmSync(dir, { recursive: true, force: true });
	const exited = new Promise<void>((resolve) =>
		child.once("close", () => {
			closed = true;
			remove();
			resolve();
		}),
	);
	await new Promise<void>((resolve, reject) => {
		let log = "";
		child.once("error", (error) => {
			remove();
			reject(new Error(`clickhouse did not start (the dev shell provides it): ${error.message}`));
		});
		child.once("exit", (code) => reject(new Error(`clickhouse exited with ${code} before it was ready:\n${log}`)));
		// The console log goes to stderr. Both streams are read to the end, so a full pipe never blocks the server.
		const read = (chunk: Buffer) => {
			log += chunk.toString();
			if (log.includes("Ready for connections")) resolve();
			if (log.length > 1_000_000) log = log.slice(-100_000);
		};
		child.stderr.on("data", read);
		child.stdout.on("data", read);
	});
	let stopped: Promise<void> | undefined;
	return {
		admin: { url: `http://127.0.0.1:${port}`, user: "default", password: "" },
		stop: () =>
			(stopped ??= (async () => {
				// A throwaway server needs no graceful shutdown, which waits out idle keep-alive connections.
				if (!closed && child.pid !== undefined) {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch (error) {
						// The group already exited, and its close is pending.
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					}
				}
				await exited;
			})()),
	};
}
