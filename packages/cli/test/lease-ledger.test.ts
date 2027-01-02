// The ledger gated commands and admitted agents hold leases in, and the owners that died holding one.

import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubGlobal, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { busyBackoff, GateDatabase } from "../src/ci/gate-database";
import { LeaseLedger, PENDING_MS, REAP_MS, REFRESH_MS } from "../src/ci/lease-ledger";
import { closeSqliteCaches, openSqliteCaches } from "../src/sys/sqlite-caches";
import { currentOwner } from "../src/sys/supervise";
import { onTestEnd, tempDir } from "./fixture";
import { config, hold, ids, queue, quote, request, start, stateOf, testLedger, until } from "./gate-shared";

afterEach(() => unstubAllGlobals());

const source = quote(fileURLToPath(new URL("../src/ci/lease-ledger.ts", import.meta.url)));

/** The PID of a process that already exited. */
const gone = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** What is printed on stderr from here on. */
function stderr(): string[] {
	const said: string[] = [];
	const spy = spyOn(process.stderr, "write").mockImplementation((text) => said.push(String(text)) > 0);
	onTestEnd(async () => void spy.mockRestore());
	return said;
}

/** A clock, and a ledger on it whose scopes stop as `stop` says. */
function clocked(stop: (unit: string) => void = () => {}) {
	const clock = { now: 1_000_000 };
	const state = tempDir();
	const now = () => clock.now;
	const ledger = testLedger(now, state, { stop, bootId: "this-boot" });
	/** Leave a lease whose owner died, or that `options` says otherwise of. */
	const other = (options: Parameters<typeof testLedger>[2] = {}) =>
		testLedger(now, state, { owner: { ...currentOwner(), pid: gone() }, bootId: "this-boot", ...options });
	return { clock, ledger, other };
}

test("leases queue in the order taken, whatever the clock says, and each connection sees them all", () => {
	const clock = { now: 1000 };
	const state = tempDir();
	const [a, b] = [testLedger(() => clock.now, state), testLedger(() => clock.now, state)];
	const first = queue(a);
	clock.now = 5;
	const second = queue(b);
	const third = queue(a);
	expect(ids(b)).toEqual([first, second, third]);
	start(a, first);
	expect(b.leases()).toMatchObject([
		{ id: first, state: "running", admittedAt: 5, createdAt: 1000 },
		{ id: second, state: "queued", admittedAt: null },
		{ id: third, state: "queued" },
	]);
	expect(b.running(first)?.id).toBe(first);
	expect(b.running(second)).toBeUndefined();
	a.release(first);
	a.release(first);
	expect(ids(b)).toEqual([second, third]);
});

test("queue positions survive releases, and restoration cannot replace another holder at the same position", () => {
	const first = testLedger();
	const a = queue(first);
	const b = queue(first);
	first.release(b);
	const c = queue(first);
	expect(first.leases().map((row) => row.seq)).toEqual([1, 3]);
	first.close();
	rmSync(first.path);
	const second = testLedger(undefined, stateOf(first));
	const newHead = queue(second);
	first.measure(a, 1);
	start(first, a);
	first.measure(c, 2);
	expect(second.leases()).toMatchObject([
		{ id: newHead, seq: 1, state: "queued" },
		{ id: a, seq: 2, state: "running" },
		{ id: c, seq: 3, state: "queued" },
	]);
	for (const id of [newHead, a, c]) second.release(id);
	queue(second);
	expect(second.leases()[0]!.seq).toBeGreaterThan(3);
});

test("a command with room starts without ever being seen to wait", () => {
	const ledger = testLedger();
	const seen: string[] = [];
	const watcher = testLedger(undefined, stateOf(ledger));
	const { wait } = ledger.enqueue(request(), () => {
		seen.push(...ids(watcher));
		return { backfilled: true, inheritsParent: false };
	});
	expect(wait).toBeUndefined();
	expect(seen).toEqual([]);
	expect(watcher.leases()).toMatchObject([{ state: "running", backfilled: true }]);
});

test("a burst of processes never starts more commands than decided, and leaves no lease", async () => {
	const state = tempDir();
	const script = `
		import { LeaseLedger, occupies } from ${source};
		const ledger = new LeaseLedger();
		const decide = (leases) => {
			const running = leases.filter(occupies).length;
			if (running > 3) throw new Error(running + " run at once");
			return running === 3 ? { wait: true } : { backfilled: false, inheritsParent: false };
		};
		for (let i = 0; i < 5; i++) {
			let { id, wait } = ledger.enqueue(${JSON.stringify(request())}, decide);
			while (wait) {
				await Bun.sleep(2);
				wait = ledger.poll(id, decide);
			}
			await Bun.sleep(1);
			ledger.release(id);
		}
		ledger.close();
	`;
	const env = { ...process.env, XDG_STATE_HOME: state };
	const callers = Array.from({ length: 12 }, () =>
		spawn(process.execPath, [config, "-e", script], { env, stdio: "inherit" }),
	);
	expect(await Promise.all(callers.map(async (child) => (await once(child, "exit"))[0]))).toEqual(callers.map(() => 0));
	expect(ids(testLedger(undefined, state))).toEqual([]);
}, 60_000);

test("snapshot omits dead leases without reaping their scopes", () => {
	const stopped: string[] = [];
	const { ledger, other } = clocked((unit) => void stopped.push(unit));
	const dead = other();
	hold(dead, { unit: "/slice/dead.scope" });
	expect(ledger.snapshot()).toEqual([]);
	expect(stopped).toEqual([]);
	expect(ledger.leases()).toEqual([]);
	expect(stopped).toEqual(["/slice/dead.scope"]);
});

test("a dead owner's lease goes at once, unless its command's scope must stop first", () => {
	const states: string[] = [];
	const { ledger, other } = clocked((unit) => {
		// Its reservation stands while it is being stopped.
		states.push(`${unit} ${other({ owner: currentOwner() }).leases()[0]?.state}`);
	});
	const dead = other();
	queue(dead);
	queue(dead, { unit: "/slice/never-started.scope" });
	hold(dead);
	expect(ids(ledger)).toEqual([]);
	expect(states).toEqual([]);
	hold(dead, { unit: "/slice/a.scope", cpus: 12 });
	expect(ids(ledger)).toEqual([]);
	expect(states).toEqual(["/slice/a.scope reaping"]);
});

test("a scope that will not stop keeps its reservation, and is tried again later", () => {
	const said = stderr();
	const unit = join(tempDir(), "a.scope");
	let stuck = true;
	const { clock, ledger, other } = clocked(() => {
		if (stuck) throw new Error("a.scope still holds processes");
	});
	hold(other(), { unit, cpus: 12 });
	const reaping = [{ state: "reaping", cpus: 12, reapStartedAt: clock.now }];
	expect(ledger.leases()).toMatchObject(reaping);
	expect(said).toEqual(["quest gate: a.scope still holds processes\n"]);
	stuck = false;
	clock.now += REAP_MS;
	expect(ledger.leases()).toMatchObject(reaping);
	clock.now++;
	expect(ledger.snapshot()).toMatchObject(reaping);
	expect(ledger.leases()).toEqual([]);
});

test("a scope whose slice is gone too has stopped", () => {
	const { ledger, other } = clocked(() => {
		throw new Error("ENOENT");
	});
	hold(other(), { unit: join(tempDir(), "background.slice", "a.scope") });
	expect(ids(ledger)).toEqual([]);
});

test("nothing outlives a reboot, even a command that was being stopped or whose PID runs again", () => {
	const stopped: string[] = [];
	const { ledger, other } = clocked((unit) => stopped.push(unit));
	const before = other({ owner: currentOwner(), bootId: "earlier-boot" });
	queue(before);
	hold(before, { unit: "/slice/a.scope" });
	const database = new Database(ledger.path);
	database.run("UPDATE leases SET state = 'reaping', reap_started_at = 1000000 WHERE unit IS NOT NULL");
	database.close();
	expect(ids(ledger)).toEqual([]);
	expect(stopped).toEqual([]);
});

test.if(process.platform === "linux")("a killed process's lease goes with it", async () => {
	const state = tempDir();
	const script = `
		import { LeaseLedger } from ${source};
		new LeaseLedger().enqueue(${JSON.stringify(request({ unit: join(state, "a.scope") }))}, () => ({ backfilled: false, inheritsParent: false }));
		process.stdout.write("held");
		setInterval(() => {}, 1000);
	`;
	const child = spawn(process.execPath, [config, "-e", script], {
		env: { ...process.env, XDG_STATE_HOME: state },
		stdio: ["ignore", "pipe", "inherit"],
	});
	await once(child.stdout, "data");
	const stopped: string[] = [];
	const ledger = testLedger(undefined, state, { stop: (unit) => void stopped.push(unit) });
	expect(ledger.leases()).toMatchObject([{ state: "running", pid: child.pid }]);
	expect(stopped).toEqual([]);
	child.kill("SIGKILL");
	await once(child, "exit");
	expect(ids(ledger)).toEqual([]);
	expect(stopped).toEqual([join(state, "a.scope")]);
});

test("a killed SQLite writer cannot strand an enqueue when post-commit reaping encounters SQLITE_BUSY", async () => {
	const said = stderr();
	const state = tempDir();
	let now = 0;
	const dead = testLedger(() => now, state);
	hold(dead, { unit: join(state, "gone.scope") });
	const lock = new Database(dead.path);
	lock.query("UPDATE leases SET pid = ?").run(gone());
	lock.close();
	const script = `
		import { Database } from "bun:sqlite";
		const writer = new Database(${quote(dead.path)});
		for await (const _ of process.stdin) {
			writer.run("BEGIN IMMEDIATE");
			writer.run("DELETE FROM leases");
			process.stdout.write("locked");
		}`;
	const child = spawn(process.execPath, [config, "-e", script], { stdio: ["pipe", "pipe", "inherit"] });
	let stopping = true;
	const ledger = testLedger(() => now, state, {
		stop: async () => {
			if (!stopping) return;
			stopping = false;
			await once(child.stdout, "data");
		},
	});
	try {
		const id = queue(ledger);
		expect(ledger.snapshot()).toMatchObject([{ state: "reaping" }, { id, state: "queued" }]);
		child.stdin.write("lock"); // Contend only with post-commit cleanup, never the enqueue transaction.
		await until(() => said.some((line) => line.includes("cannot reap")));
		expect(said.join("")).toContain("locked");
		expect(ids(ledger)).toContain(id);
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
		ledger.release(id);
		now += REAP_MS + 1;
		ledger.leases();
		await until(() => ids(ledger).length === 0);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
});

test("an owner no start time identifies keeps its leases, waiting or running, only while it refreshes them", () => {
	const { clock, ledger, other } = clocked();
	ledger.leases(); // Finish taking the initialization lock before intercepting the lease timers.
	const beats: (() => void)[] = [];
	stubGlobal("setInterval", (beat: () => void, delay: number) => {
		expect(delay).toBe(REFRESH_MS);
		beats.push(beat);
		return setTimeout(() => {}, 0);
	});
	const { host, pid } = currentOwner();
	const mac = other({ owner: { host, pid } });
	const held = [queue(mac), hold(mac)];
	expect(beats).toHaveLength(2);
	for (let i = 0; i < 5; i++) {
		clock.now += 3 * REFRESH_MS - 1;
		expect(ids(ledger)).toEqual(held);
		for (const beat of beats) beat();
	}
	clock.now += 3 * REFRESH_MS;
	expect(ids(ledger)).toEqual([]);
	// A host that slept through its refreshes takes its place back.
	for (const beat of beats) beat();
	expect(mac.leases()).toMatchObject([
		{ id: held[0], state: "queued" },
		{ id: held[1], state: "running" },
	]);
	// Polling does too, before the next refresh.
	clock.now += 3 * REFRESH_MS;
	expect(mac.poll(held[0]!, () => ({ wait: true }))).toBe(true);
	expect(ids(ledger)).toEqual([held[0]!]);
	for (const beat of beats) beat();
	mac.release(held[0]!);
	for (const beat of beats) beat();
	expect(ids(ledger)).toEqual([held[1]!]);
});

test("a PID without a start time cannot hold a lease across a backward clock step", () => {
	const { ledger, clock, other } = clocked();
	const { host, pid } = currentOwner();
	queue(other({ owner: { host, pid } }));
	clock.now -= 3 * REFRESH_MS;
	expect(ids(ledger)).toEqual([]);
});

test("an admitted agent's lease lasts a while, whichever way the clock moves, and becomes one command's", () => {
	const { clock, ledger } = clocked();
	const claim = () => ledger.claimAgent({ cpus: 4, predictedBytes: 8 }, () => null) as { id: string };
	const { id } = claim();
	expect(id).toStartWith("agent-");
	expect(ledger.claimAgent({ cpus: 4, predictedBytes: 8 }, (leases) => leases.length)).toEqual({ reason: 1 });
	clock.now += PENDING_MS - 1;
	const command = queue(ledger, { agent: id, cpus: 6 });
	expect(command).toBe(id);
	expect(ledger.leases()).toMatchObject([{ id, kind: "command", state: "queued", cpus: 6, createdAt: clock.now }]);
	expect(queue(ledger, { agent: id })).toStartWith("cmd-");
	const late = claim();
	clock.now -= PENDING_MS;
	expect(queue(ledger, { agent: late.id })).not.toBe(late.id);
	expect(ledger.leases().map(({ kind }) => kind)).toEqual(["command", "command", "command"]);
});

test("a damaged ledger is set aside, and those still running count again once they report", () => {
	const said = stderr();
	const ledger = testLedger();
	const id = hold(ledger, { cpus: 12 });
	closeSqliteCaches();
	writeFileSync(ledger.path, "not a database, and long enough to be read as one".repeat(100));
	const other = testLedger(undefined, stateOf(ledger));
	expect(ids(other)).toEqual([]);
	expect(said).toEqual([expect.stringContaining("moved the damaged lease ledger to")]);
	const aside = readdirSync(dirname(ledger.path)).filter((name) => name.endsWith(".corrupt"));
	expect(aside).toHaveLength(1);
	expect(readFileSync(join(dirname(ledger.path), aside[0]!), "utf8")).toStartWith("not a database");
	ledger.measure(id, 7);
	expect(other.leases()).toMatchObject([{ id, state: "running", cpus: 12, currentRssBytes: 7 }]);
});

test("a ledger removed while open is made again", () => {
	const ledger = testLedger();
	const id = hold(ledger);
	// Windows removes no open file.
	closeSqliteCaches();
	ledger.leases();
	if (process.platform === "win32") closeSqliteCaches();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(ledger.path + suffix, { force: true });
	ledger.measure(id, 7);
	expect(testLedger(undefined, stateOf(ledger)).leases()).toMatchObject([{ id, currentRssBytes: 7 }]);
});

test("a ledger of a layout this version does not know is refused, not emptied", () => {
	const ledger = testLedger();
	queue(ledger);
	closeSqliteCaches();
	const database = new Database(ledger.path);
	database.run("PRAGMA user_version = 9");
	expect(() => ledger.leases()).toThrow("holds version 9, not 1");
	expect(database.query("SELECT id FROM leases").all()).toHaveLength(1);
	database.close();
});

test("the CLI's teardown closes every ledger, whose directory can then be removed", () => {
	const before = openSqliteCaches.size;
	const state = tempDir();
	const ledger = new LeaseLedger({ env: { XDG_STATE_HOME: state } });
	expect(existsSync(ledger.path)).toBe(false);
	ledger.leases();
	expect(openSqliteCaches.size).toBe(before + 1);
	closeSqliteCaches();
	expect(openSqliteCaches.size).toBe(0);
	rmSync(state, { recursive: true });
	mkdirSync(state);
});

test("slow host sampling runs outside the SQLite write lock and concurrent writers never fail with database is locked", async () => {
	const state = tempDir();
	const gateSource = quote(fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url)));
	const seed = testLedger(undefined, state);
	const running = hold(seed, { cpus: 4, predictedBytes: 4 * 2 ** 30 });
	const head = queue(seed, { cpus: 4, predictedBytes: 60 * 2 ** 30 });
	// Three processes backfill concurrently while each host.memory() pauses 350ms (0% CPU via Atomics.wait).
	// Before moving sampling out of BEGIN IMMEDIATE, they serialized and double-sampled; now their sample windows overlap.
	const slowScript = `
		import { admit, LIGHT_CPUS, LIGHT_MEMORY } from ${gateSource};
		import { LeaseLedger } from ${source};
		const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
		const ledger = new LeaseLedger();
		let calls = 0;
		let start = 0;
		let end = 0;
		const host = {
			cpuBudget: 32,
			idleFloor: true,
			memory() {
				calls++;
				start = Date.now();
				pause(350);
				end = Date.now();
				return { total: 64 * 2 ** 30, available: 20 * 2 ** 30 };
			},
			pressure: () => null,
		};
		const id = await admit(ledger, host, new AbortController().signal, {
			unit: null, priority: false, light: true, cpus: LIGHT_CPUS, predictedBytes: LIGHT_MEMORY, parentId: null,
			waited: { load: 0, memory: 0, queue: 0 }, notice() {},
		});
		ledger.measure(id, 512 * 2 ** 20);
		ledger.release(id);
		ledger.close();
		process.stdout.write(JSON.stringify({ calls, start, end }));
	`;
	// Simultaneous enqueue/measure/poll/release traffic beside the slow samplers: cap occupied leases at 2 (1 seed + 1 slot)
	// across 3 traffic workers so real poll() loops run concurrently with writes and never hit SQLITE_BUSY.
	const busyScript = `
		import { LeaseLedger, occupies } from ${source};
		const ledger = new LeaseLedger();
		const decide = (leases: any[]) =>
			leases.filter(occupies).length >= 2 ? { wait: true as const } : { backfilled: false, inheritsParent: false };
		let polls = 0;
		for (let i = 0; i < 4; i++) {
			let { id, wait } = ledger.enqueue(${JSON.stringify(request({ light: true, cpus: 1, predictedBytes: 2 ** 30 }))}, decide);
			while (wait) {
				polls++;
				await Bun.sleep(5);
				wait = ledger.poll(id, decide);
			}
			ledger.measure(id, (i + 1) * 100 * 2 ** 20);
			await Bun.sleep(15);
			ledger.release(id);
		}
		ledger.close();
		process.stdout.write(JSON.stringify({ polls }));
	`;
	const env = { ...process.env, XDG_STATE_HOME: state };
	const runChild = async (script: string) => {
		const child = spawn(process.execPath, [config, "-e", script], { env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		const [code] = await once(child, "exit");
		return { code, out, err };
	};
	const [slow, traffic] = await Promise.all([
		Promise.all(Array.from({ length: 3 }, () => runChild(slowScript))),
		Promise.all(Array.from({ length: 3 }, () => runChild(busyScript))),
	]);
	for (const r of [...slow, ...traffic]) {
		expect(r.code, r.err).toBe(0);
		expect(r.err).not.toContain("database is locked");
	}
	const windows = slow.map((r) => JSON.parse(r.out) as { calls: number; start: number; end: number });
	for (const w of windows) expect(w.calls).toBe(1);
	// Parallel sampling outside BEGIN IMMEDIATE means at least two slow host.memory() intervals overlap.
	const overlapped = windows.some((a, i) => windows.some((b, j) => i < j && a.start < b.end && b.start < a.end));
	expect(overlapped).toBe(true);
	const totalPolls = traffic.reduce((sum, r) => sum + (JSON.parse(r.out) as { polls: number }).polls, 0);
	expect(totalPolls).toBeGreaterThan(0);
	seed.release(head);
	seed.release(running);
	expect(ids(seed)).toEqual([]);
}, 15_000);

test("GateDatabase retries transient SQLITE_BUSY and SQLITE_BUSY_SNAPSHOT, but fails loudly on long locks and non-busy errors", async () => {
	expect(busyBackoff(0, () => 0)).toBe(5);
	expect(busyBackoff(0, () => 1)).toBe(15);
	expect(busyBackoff(10, () => 1)).toBe(300);

	class ProbeDb extends GateDatabase {
		exec<T>(fn: (db: Database) => T): T {
			return this.run(fn);
		}
	}
	const dir = tempDir();
	const db = new ProbeDb(join(dir, "probe.sqlite"), 1, "probe", "CREATE TABLE t (x INT)");
	onTestEnd(async () => db.close());

	// Transient SQLITE_BUSY_SNAPSHOT retries and succeeds.
	let attempts = 0;
	expect(
		db.exec(() => {
			if (++attempts === 1) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY_SNAPSHOT" });
			return "ok";
		}),
	).toBe("ok");
	expect(attempts).toBe(2);

	// Non-busy error fails immediately without retrying.
	let nonBusyAttempts = 0;
	expect(() =>
		db.exec(() => {
			nonBusyAttempts++;
			throw Object.assign(new Error("constraint failed"), { code: "SQLITE_CONSTRAINT" });
		}),
	).toThrow("constraint failed");
	expect(nonBusyAttempts).toBe(1);

	// Real multi-process transient lock (~700ms > 500ms busy_timeout) succeeds via bounded jittered retry.
	db.exec((conn) => conn.run("INSERT INTO t VALUES (1)"));
	const holdScript = `
		import { Database } from "bun:sqlite";
		const conn = new Database(${quote(db.path)});
		conn.run("BEGIN IMMEDIATE");
		conn.run("INSERT INTO t VALUES (2)");
		process.stdout.write("locked");
		const ms = Number(process.argv[1]);
		if (ms > 0) {
			await Bun.sleep(ms);
			conn.run("COMMIT");
			conn.close();
		} else {
			for await (const _ of process.stdin) break;
			conn.run("ROLLBACK");
			conn.close();
		}
	`;
	const transient = spawn(process.execPath, [config, "-e", holdScript, "700"], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	await once(transient.stdout, "data");
	db.exec((conn) => conn.transaction(() => conn.run("INSERT INTO t VALUES (3)")).immediate());
	await once(transient, "exit");
	expect(db.exec((conn) => conn.query<{ x: number }, []>("SELECT x FROM t ORDER BY x").all())).toEqual([
		{ x: 1 },
		{ x: 2 },
		{ x: 3 },
	]);

	// A long lock exceeding the retry budget must NOT be hidden: it fails loudly with SQLITE_BUSY.
	const stuck = spawn(process.execPath, [config, "-e", holdScript, "0"], { stdio: ["pipe", "pipe", "inherit"] });
	try {
		await once(stuck.stdout, "data");
		expect(() => db.exec((conn) => conn.transaction(() => conn.run("INSERT INTO t VALUES (4)")).immediate())).toThrow(
			/database is locked/,
		);
	} finally {
		stuck.stdin.end();
		await once(stuck, "exit");
	}
}, 15_000);

test("measure delta-gates redundant RSS writes when PID identity is recorded while preserving quarantine recovery", () => {
	const said = stderr();
	const ledger = testLedger();
	const id = hold(ledger, { cpus: 4 });
	ledger.measure(id, 1000);
	expect(ledger.leases()[0]!.currentRssBytes).toBe(1000);

	// Hold an exclusive lock on another connection: a <5% RSS delta takes only a cheap read and never blocks or writes.
	const blocker = new Database(ledger.path);
	try {
		blocker.run("BEGIN IMMEDIATE");
		blocker.run("UPDATE positions SET last = last");
		ledger.measure(id, 1040); // +4% < 5% -> skipped without taking write lock
		ledger.measure(id, 1000); // 0% -> skipped without taking write lock
		blocker.run("ROLLBACK");
	} finally {
		blocker.close();
	}
	expect(said).toEqual([]);
	expect(ledger.leases()[0]!.currentRssBytes).toBe(1000);

	// Cumulative drift >= 5% relative to last written value (1000 -> 1050) writes.
	ledger.measure(id, 1050);
	expect(ledger.leases()[0]!.currentRssBytes).toBe(1050);

	// Quarantine/replacement recovery works even when RSS changes 0%.
	closeSqliteCaches();
	writeFileSync(ledger.path, "not a database, and long enough to be read as one".repeat(100));
	const other = testLedger(undefined, stateOf(ledger));
	expect(ids(other)).toEqual([]);
	ledger.measure(id, 1050);
	expect(other.leases()).toMatchObject([{ id, state: "running", cpus: 4, currentRssBytes: 1050 }]);
});
