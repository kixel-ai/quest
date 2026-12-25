import { afterEach, describe, expect, mock, test, vi } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { constants, hostname } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseHostLogEntry } from "@kixel-ai/quest-core/host-metrics";
import { stubEnv, stubGlobal, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admission } from "../src/ci/admission";
import { repeated, worktree } from "../src/ci/failures";
import {
	admit,
	blocked,
	COMMAND_MEMORY,
	cgroupMemory,
	commandName,
	darwinMemory,
	darwinPressure,
	gate,
	type Host,
	Line,
	linuxPressure,
	type Pressure,
	RAMP_MS,
	SETTLE_MS,
	saturated,
	type Ticket,
	thisHost,
	type Wait,
} from "../src/ci/gate";
import { hostProbeOutput } from "../src/ci/probe";
import { argumentBoundary } from "../src/commands/arguments";
import { main } from "../src/main";
import { processStart } from "../src/pr/hold-owners";
import { readWaits } from "../src/pr/waits";
import { type Cancellation, type GroupProbe, signalGroup, statProcess } from "../src/sys/interrupt";
import {
	alive,
	CANCEL_GRACE,
	currentOwner,
	job,
	reap,
	type SuperviseOptions,
	scopeUnit,
	stopScope,
	supervise,
} from "../src/sys/supervise";
import { created, described, INTERRUPTS, onTerminal, onTestEnd, pipeReceipt, run, signalled, tempDir } from "./fixture";

const GiB = 2 ** 30;
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
// Bun reads the checkout's config only from its working directory, which Just changes.
const config = `--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`;
const quote = (word: string) => JSON.stringify(word);

afterEach(() => unstubAllEnvs());

/** CPU stalls that hold a command. */
const STALLED: Pressure = { avg10: 50, avg60: 50 };

/** A host with room for `slots` commands, and memory and CPU pressure the test sets. */
function testHost({ slots = 2, available = Infinity, idleFloor = true, cpu = null as Pressure | null } = {}) {
	const memory = () => ({ total: 64 * GiB, available: host.available });
	const host = { slots, idleFloor, available, cpu, memory, pressure: () => host.cpu };
	return host satisfies Host;
}

/** A line in a state directory of its own, with the clock given. */
const testLine = (now?: () => number, state = tempDir()) =>
	new Line("commands", { env: { XDG_STATE_HOME: state }, now });

/** Whether this host's file modes bind the user running the tests, which root ignores. */
const REFUSES = process.platform === "linux" && process.getuid?.() !== 0;

/** A state directory that refuses writes, as a sandbox's does. */
function unwritable(): string {
	const state = tempDir();
	chmodSync(state, 0o500);
	onTestEnd(async () => chmodSync(state, 0o700));
	return state;
}

const numbers = (line: Line) => line.tickets().map(({ number }) => number);

const unwaited = () => ({ load: 0, memory: 0, queue: 0 });

/** Leaves the gate under test outermost, admitted in a line of its own, whatever runs the tests. */
function outermost() {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("XDG_STATE_HOME", tempDir());
}

test("a ticket starts once fewer tickets than slots are ahead of it, in the order taken", () => {
	const host = testHost();
	const waiting = [1, 2, 3, 4].map((number): Ticket => ({ number }));
	const starts = (tickets: Ticket[]) =>
		tickets.filter(({ number }) => blocked(host, tickets, number, 0) === undefined).map(({ number }) => number);
	expect(starts(waiting)).toEqual([1, 2]);
	expect(blocked(host, waiting, 4, 0)).toEqual({ reason: "queue", ahead: 3, running: 0 });
	// A running command keeps its slot, whichever finishes first.
	const running = waiting.map((ticket) => (ticket.number < 3 ? { ...ticket, admitted: 0 } : ticket));
	expect(blocked(host, running, 3, 0)).toEqual({ reason: "queue", ahead: 0, running: 2 });
	expect(blocked(host, running.slice(1), 3, 0)).toBeUndefined();
	expect(thisHost.slots).toBeGreaterThanOrEqual(1);
});

test("a command needs its memory free after what those ahead and just admitted have yet to use", () => {
	const host = testHost({ slots: 8 });
	const need = (tickets: Ticket[], own: number, now = 0) => {
		// The least available memory, in commands' worth, that starts it.
		for (let commands = 0; commands < 9; commands++) {
			host.available = commands * COMMAND_MEMORY;
			const wait = blocked(host, tickets, own, now);
			if (wait === undefined) return commands;
			expect(wait.reason).toBe("memory");
		}
		return Infinity;
	};
	expect(need([{ number: 1 }], 1)).toBe(1);
	expect(need([{ number: 1 }, { number: 2 }, { number: 3 }], 3)).toBe(3);
	// Later callers do not hold back earlier ones, except once they started.
	expect(need([{ number: 1 }, { number: 2 }], 1)).toBe(1);
	expect(need([{ number: 1 }, { number: 2, admitted: 0 }], 1)).toBe(2);
	// Once grown, a command's use shows in the host's available memory instead.
	const running = [{ number: 1, admitted: 0 }, { number: 2 }];
	expect(need(running, 2, 1)).toBe(2);
	expect(need(running, 2, RAMP_MS)).toBe(1);
	host.available = 1.5 * COMMAND_MEMORY;
	expect(blocked(host, running, 2, RAMP_MS / 2 - 1)?.reason).toBe("memory");
	expect(blocked(host, running, 2, RAMP_MS / 2)).toBeUndefined();
	// A small host asks for a quarter of its memory.
	const small: Host = { ...host, slots: 1, memory: () => ({ total: 2 * GiB, available: GiB / 2 }) };
	expect(blocked(small, [{ number: 1 }], 1, 0)).toBeUndefined();
});

test("a priority caller passes the line and the slots, waiting only for memory beside the running commands", () => {
	const host = testHost({ slots: 1, available: 2 * COMMAND_MEMORY });
	const tickets = [{ number: 1, admitted: 0 }, { number: 2 }, { number: 3 }];
	expect(blocked(host, tickets, 3, 0)?.reason).toBe("queue");
	expect(blocked(host, tickets, 3, 0, true)).toBeUndefined();
	host.available -= 1;
	expect(blocked(host, tickets, 3, 0, true)).toEqual({ reason: "memory", ahead: 0, running: 1 });
	// Once started, it holds a slot against those it passed.
	const passed = [{ number: 2 }, { number: 3, admitted: 0 }];
	expect(blocked(host, passed, 2, 0)).toEqual({ reason: "queue", ahead: 0, running: 1 });
});

test("waiting priority tickets keep their memory from each other, in order", () => {
	const host = testHost({ slots: 8, available: COMMAND_MEMORY });
	const tickets: Ticket[] = [{ number: 1 }, { number: 2, priority: true }, { number: 3, priority: true }];
	const starts = () =>
		tickets
			.slice(1)
			.filter(({ number, priority }) => blocked(host, tickets, number, 0, priority) === undefined)
			.map(({ number }) => number);
	expect(starts()).toEqual([2]);
	host.available = 2 * COMMAND_MEMORY;
	expect(starts()).toEqual([2, 3]);
	expect(blocked(testHost({ available: 0, idleFloor: false }), tickets, 3, 0, true)?.reason).toBe("memory");
});

test("concurrent priority callers never start on the same free memory", async () => {
	const line = testLine();
	const host = testHost({ slots: 1, available: COMMAND_MEMORY });
	const cancel = new AbortController();
	/** Queues a priority caller, returning its admission and what it first waits for. */
	const caller = () => {
		let admission!: Promise<number>;
		const waits = new Promise<Wait>((notice) => {
			admission = admit(line, host, cancel.signal, { priority: true, waited: unwaited(), notice });
		});
		return { admission, waits };
	};
	const first = await caller().admission;
	const second = caller();
	expect(await second.waits).toEqual({ reason: "memory", ahead: 0, running: 1 });
	// The one behind it counts both the command still growing and the one waiting ahead.
	const third = caller();
	expect(await third.waits).toEqual({ reason: "memory", ahead: 1, running: 1 });
	cancel.abort();
	await Promise.allSettled([second.admission, third.admission]);
	expect(numbers(line)).toEqual([first]);
});

// A read that failed would count the ticket as released, so the reader tolerates no error, on Windows either.
test("a ticket is admitted whole while other gates read it", async () => {
	const line = testLine();
	const own = line.take();
	const file = join(line.directory, String(own));
	const reader = `
		const { readFileSync } = require("node:fs");
		let torn = 0;
		process.stdout.write("ready");
		process.stdin.on("end", () => { process.stdout.write(" torn " + torn); process.exit(); }).resume();
		(function read() {
			for (let i = 0; i < 50; i++) {
				const text = readFileSync(process.argv[1], "utf8");
				try { JSON.parse(text); } catch { torn++; }
			}
			setImmediate(read);
		})();`;
	const child = spawn(process.execPath, ["-e", reader, file], { stdio: ["pipe", "pipe", "inherit"] });
	let output = "";
	child.stdout.on("data", (chunk) => (output += chunk));
	await once(child.stdout, "data");
	for (let i = 0; i < 200; i++) line.admit(own);
	child.stdin.end();
	await once(child, "close");
	expect(output).toBe("ready torn 0");
	expect(line.tickets()).toMatchObject([{ number: own, admitted: expect.any(Number) }]);
	expect(readdirSync(line.directory)).toEqual([String(own)]);
}, 30_000);

test("where the host has no idle floor, as on macOS, a command starts beside nothing whatever memory reads", () => {
	const host = testHost({ available: 0, idleFloor: false });
	expect(blocked(host, [{ number: 1 }, { number: 2 }], 1, 0)).toBeUndefined();
	expect(blocked(host, [{ number: 1 }, { number: 2 }], 2, 0)?.reason).toBe("memory");
	expect(blocked(host, [{ number: 1, admitted: -RAMP_MS }, { number: 2 }], 2, 0)?.reason).toBe("memory");
	expect(thisHost.idleFloor).toBe(process.platform !== "darwin");
});

test("a ticket created below a later one is given up for a place behind it", () => {
	const state = tempDir();
	const other = testLine(() => 1000, state);
	let taken: number | undefined;
	// The other caller takes its ticket after this one chose a number, but before it created the file.
	const line = testLine(() => {
		taken ??= other.take();
		return 900;
	}, state);
	expect(line.take()).toBe(1001);
	expect(taken).toBe(1000);
	expect(numbers(line)).toEqual([1000, 1001]);
	// Callers in the same millisecond, or after the clock stepped back, still queue in order.
	expect(testLine(() => 5, state).take()).toBe(1002);
});

test("a dead owner's ticket frees its place, and a half-written one only once its writer must have died", () => {
	const line = testLine();
	const own = line.take();
	const file = (number: number) => join(line.directory, String(number));
	const { pid } = spawnSync(process.execPath, ["-e", ""]);
	writeFileSync(file(1), JSON.stringify({ owner: { ...currentOwner(), pid } }));
	writeFileSync(file(2), "");
	expect(numbers(line)).toEqual([2, own]);
	const stale = new Date(Date.now() - 60_000);
	utimesSync(file(2), stale, stale);
	// Another host's owner cannot be checked, but neither shares this line.
	expect(numbers(line)).toEqual([own]);
	expect(readdirSync(line.directory)).toEqual([String(own)]);
	line.release(own);
	line.release(own);
	expect(numbers(line)).toEqual([]);
});

test("an owner without a start time to identify it keeps its ticket only while it refreshes it", () => {
	const line = testLine();
	const { start: _, ...owner } = currentOwner();
	const file = join(line.directory, "1");
	writeFileSync(file, JSON.stringify({ owner }));
	expect(numbers(line)).toEqual([1]);
	const stale = new Date(Date.now() - 61_000);
	utimesSync(file, stale, stale);
	expect(numbers(line)).toEqual([]);
});

test("a state directory broken for another reason than a sandbox fails the gate", () => {
	const state = join(tempDir(), "file");
	writeFileSync(state, "");
	expect(() => testLine(undefined, state)).toThrow();
});

/** A slice's cgroup directory with these scopes in it, each still holding processes or not. */
function slice(scopes: Record<string, boolean>) {
	const directory = tempDir();
	for (const [name, populated] of Object.entries(scopes)) {
		mkdirSync(join(directory, name));
		writeFileSync(join(directory, name, "cgroup.kill"), "");
		writeFileSync(join(directory, name, "cgroup.events"), `populated ${Number(populated)}\nfrozen 0\n`);
	}
	const killed = () => Object.keys(scopes).filter((name) => readFileSync(join(directory, name, "cgroup.kill"), "utf8"));
	return { directory, killed };
}

test("stopping a scope kills it and those nested in it at any depth, but no other", () => {
	const nested = ["quest-gate-a.scope", "quest-gate-a-1.scope", "quest-gate-a-1-2.scope"];
	const { directory, killed } = slice(
		Object.fromEntries([...nested, "quest-gate-ab.scope", "quest-gate-b.scope"].map((name) => [name, false])),
	);
	stopScope(join(directory, nested[1]!));
	expect(killed()).toEqual(nested.slice(1));
	stopScope(join(directory, nested[0]!));
	expect(killed()).toEqual(nested);
});

test("a scope systemd already removed is stopped, and those nested in it are still killed", () => {
	const { directory, killed } = slice({ "quest-gate-a-1.scope": false });
	stopScope(join(directory, "quest-gate-a.scope"));
	expect(killed()).toEqual(["quest-gate-a-1.scope"]);
	expect(() => stopScope(join(directory, "missing", "quest-gate-a.scope"))).toThrow(/cannot confirm .* ENOENT/);
});

test("a scope that keeps its processes, or one nested in it, fails the stop", () => {
	const { directory } = slice({ "quest-gate-a.scope": false, "quest-gate-a-1.scope": true });
	expect(() => stopScope(join(directory, "quest-gate-a-1.scope"), 0)).toThrow("cannot confirm that");
	expect(() => stopScope(join(directory, "quest-gate-a.scope"), 0)).toThrow(
		"quest-gate-a-1.scope still holds processes",
	);
});

test.if(REFUSES)("a line in a state directory that cannot be written is shared under TMPDIR, saying so once", () => {
	const scratch = tempDir();
	const state = unwritable();
	stubEnv("TMPDIR", scratch);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	onTestEnd(async () => void stderr.mockRestore());
	const line = testLine(undefined, state);
	expect(line.directory.startsWith(`${scratch}/quest-gate-`)).toBe(true);
	expect(testLine(undefined, state).directory).toBe(line.directory);
	expect(statSync(line.directory).mode & 0o777).toBe(0o700);
	expect(stderr.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining("do not count the host's")]);
});

test("concurrent processes never exceed the slots, and every one runs", async () => {
	const dir = tempDir();
	const log = join(dir, "log");
	const script = join(dir, "caller.ts");
	writeFileSync(log, "");
	writeFileSync(
		script,
		`import { appendFileSync } from "node:fs";
		import { admit, Line } from ${quote(fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url)))};
		const line = new Line("commands");
		const host = { slots: 2, idleFloor: true, memory: () => ({ total: 1, available: 64 }), pressure: () => null };
		const options = { waited: { load: 0, memory: 0, queue: 0 }, notice() {} };
		const ticket = await admit(line, host, new AbortController().signal, options);
		appendFileSync(${quote(log)}, "+");
		await new Promise((resolve) => setTimeout(resolve, 20));
		appendFileSync(${quote(log)}, "-");
		line.release(ticket);`,
	);
	const env = { ...process.env, XDG_STATE_HOME: dir };
	const callers = Array.from({ length: 6 }, () => spawn(process.execPath, [config, script], { env, stdio: "inherit" }));
	expect(await Promise.all(callers.map(async (child) => (await once(child, "exit"))[0]))).toEqual(callers.map(() => 0));
	let running = 0;
	for (const event of readFileSync(log, "utf8")) {
		running += event === "+" ? 1 : -1;
		expect(running).toBeLessThanOrEqual(2);
	}
	expect(readFileSync(log, "utf8")).toHaveLength(12);
});

test("a queued caller learns why it waits, starts once a slot frees, and leaves the line when cancelled", async () => {
	const line = testLine();
	const host = testHost({ slots: 1 });
	const stop = new AbortController();
	const waited = unwaited();
	const held = await admit(line, host, stop.signal, { waited, notice: () => {} });
	expect(line.tickets()).toMatchObject([{ number: held, admitted: expect.any(Number) }]);
	const waits: Wait[] = [];
	const second = admit(line, host, stop.signal, {
		waited,
		notice: (wait) => {
			waits.push(wait);
			line.release(held);
		},
	});
	const own = await second;
	expect(waits).toEqual([{ reason: "queue", ahead: 0, running: 1 }]);
	expect(waited.queue).toBeGreaterThan(0);
	expect(waited.memory).toBe(0);
	const cancelled = admit(line, host, stop.signal, { waited, notice: () => stop.abort("SIGTERM") });
	expect(await cancelled.catch((error) => error)).toBeInstanceOf(Error);
	expect(numbers(line)).toEqual([own]);
});

test("a saturated host holds a command with a free slot, but never the only one", () => {
	const running = [{ number: 1, admitted: 0 }, { number: 2 }];
	for (const idleFloor of [true, false]) {
		const host = testHost({ slots: 8, idleFloor, cpu: STALLED });
		expect(blocked(host, running, 2, 0)).toEqual({ reason: "load", ahead: 0, running: 1 });
		// Work outside the gate may saturate the host for good, so one starts at a time, the first in line.
		expect(blocked(host, [{ number: 1 }, { number: 2 }], 1, 0)).toBeUndefined();
		expect(blocked(host, [{ number: 1 }, { number: 2 }], 2, 0)).toEqual({ reason: "load", ahead: 1, running: 0 });
		expect(blocked(host, running, 2, 0, true)).toBeUndefined();
		host.cpu = null;
		expect(blocked(host, running, 2, 0)).toBeUndefined();
	}
	// A priority caller still waits for memory.
	const full = testHost({ available: 0, cpu: STALLED });
	expect(blocked(full, running, 2, 0, true)?.reason).toBe("memory");
});

test("what a saturated host held starts one at a time until its long average eases", () => {
	const host = testHost({ slots: 8, cpu: { avg10: 5, avg60: 30 } });
	const tickets: Ticket[] = [{ number: 1, admitted: -RAMP_MS }, { number: 2 }, { number: 3 }];
	const starts = (now: number) =>
		tickets
			.filter(({ number, admitted }) => admitted === undefined && !blocked(host, tickets, number, now))
			.map(({ number }) => number);
	expect(starts(0)).toEqual([2]);
	tickets[1]!.admitted = 0;
	expect(starts(SETTLE_MS - 1)).toEqual([]);
	expect(starts(SETTLE_MS)).toEqual([3]);
	host.cpu = { avg10: 5, avg60: 14.99 };
	expect(starts(0)).toEqual([3]);
	tickets[1]!.admitted = undefined;
	expect(starts(0)).toEqual([2, 3]);
});

test("CPUs are saturated by a spike, or by a lower level both averages hold", () => {
	const cases: [Pressure | null, boolean][] = [
		[null, false],
		[{ avg10: 40, avg60: 0 }, true],
		[{ avg10: 39.99, avg60: 14.99 }, false],
		[{ avg10: 15, avg60: 15 }, true],
		// Ended, whatever the long average still remembers.
		[{ avg10: 14.99, avg60: 90 }, false],
		[{ load1: 2, load5: 0 }, true],
		[{ load1: 1.99, load5: 1.49 }, false],
		[{ load1: 1.5, load5: 1.5 }, true],
		[{ load1: 1.49, load5: 9 }, false],
	];
	for (const [pressure, expected] of cases) expect([pressure, saturated(pressure)]).toEqual([pressure, expected]);
});

test("a burst of stalls holds the gate within seconds, and releases it once, soon after it ends", () => {
	/** When `saturated` changes, in seconds, for a host fully stalled for its first `burst` of 120, as Linux averages it. */
	const changes = (burst: number) => {
		const pressure = { avg10: 0, avg60: 0 };
		const found: number[] = [];
		for (let at = 2; at <= 120; at += 2) {
			const before = saturated(pressure);
			const stalled = at <= burst ? 100 : 0;
			pressure.avg10 += (stalled - pressure.avg10) * (1 - Math.exp(-2 / 10));
			pressure.avg60 += (stalled - pressure.avg60) * (1 - Math.exp(-2 / 60));
			if (saturated(pressure) !== before) found.push(at);
		}
		return found;
	};
	expect(changes(4)).toEqual([]);
	// The 60-second average alone would first show it at 10 seconds.
	expect(changes(20)).toEqual([6, 38]);
	expect(changes(60)).toEqual([6, 80]);
});

test("CPU pressure reads Linux's stalls, and macOS's load per CPU", () => {
	const file = join(tempDir(), "cpu");
	expect(linuxPressure(file)).toBeNull();
	const full = "full avg10=0.00 avg60=0.00 avg300=0.00 total=0";
	writeFileSync(file, `some avg10=50.50 avg60=7.02 avg300=3.10 total=10018168115\n${full}\n`);
	expect(linuxPressure(file)).toEqual({ avg10: 50.5, avg60: 7.02 });
	writeFileSync(file, `${full}\n`);
	expect(() => linuxPressure(file)).toThrow("cannot read CPU pressure");
	// The 15-CPU Mac of issue 2493.
	expect(darwinPressure([43.61, 30, 9], 15)).toEqual({ load1: 2.91, load5: 2 });
	if (process.platform === "win32") expect(thisHost.pressure()).toBeNull();
	if (process.platform === "darwin")
		expect(thisHost.pressure()).toEqual({ load1: expect.any(Number), load5: expect.any(Number) });
});

test("a gate held by CPU pressure says so and logs the wait", async () => {
	const { logs } = hostMetricsConfig(true);
	const host = testHost({ cpu: STALLED });
	const line = new Line("commands");
	line.admit(line.take());
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => {
		host.cpu = null;
		return true;
	});
	try {
		expect(await gate([process.execPath, "-e", "0"], { host })).toBe(0);
		expect(stderr.mock.calls.map(([text]) => text)).toEqual([
			"quest gate: waiting for CPU pressure to ease (0 waiting ahead, 1 running)\n",
		]);
	} finally {
		stderr.mockRestore();
	}
	const [logged] = hostRuns(logs);
	if (logged?.kind !== "gate") throw new Error("expected a gate run");
	expect(logged.waited!.load).toBeGreaterThan(0);
	expect(logged).toMatchObject({ waitReason: "load", waited: { memory: 0, queue: 0 } });
});

test("a cap on the cgroup commands run in bounds their memory, whose file cache counts as free", () => {
	const root = tempDir();
	const files = (group: string, high: string, max: string) => {
		mkdirSync(join(root, group), { recursive: true });
		const stat = `anon ${2 * GiB}\ninactive_file ${GiB}\nactive_file ${GiB}\nshmem 5\n`;
		const contents = { "memory.high": high, "memory.max": max, "memory.current": String(6 * GiB), "memory.stat": stat };
		for (const [name, text] of Object.entries(contents))
			writeFileSync(join(root, group, name), `${text}\n`.replace(/\n\n$/, "\n"));
	};
	const own = () => "/container";
	// Without a user manager, as in a container, the caller's own cgroup holds the command too.
	files("container", "max", String(8 * GiB));
	expect(cgroupMemory(root, "user", own)).toEqual({ total: 8 * GiB, available: 4 * GiB });
	// With one, only its background slice does, and one that holds nothing has no cgroup.
	mkdirSync(join(root, "user"));
	expect(cgroupMemory(root, "user", own)).toEqual({ total: Infinity, available: Infinity });
	files("user/background.slice", String(16 * GiB), String(32 * GiB));
	expect(cgroupMemory(root, "user", own)).toEqual({ total: 16 * GiB, available: 12 * GiB });
	files("user/background.slice", "max", "max");
	expect(cgroupMemory(root, "user", own).available).toBe(Infinity);
	files("user/background.slice", String(GiB), "max");
	expect(cgroupMemory(root, "user", own).available).toBe(0);
	// A cap further up holds whether or not the cgroup below it exists or has a cap of its own.
	files("user", "max", String(6 * GiB));
	files("user/background.slice", String(16 * GiB), "max");
	expect(cgroupMemory(root, "user", own)).toEqual({ total: 6 * GiB, available: 2 * GiB });
	rmSync(join(root, "user/background.slice"), { recursive: true });
	expect(cgroupMemory(root, "user", own)).toEqual({ total: 6 * GiB, available: 2 * GiB });
	expect(cgroupMemory(root, "none", () => "/container/nested")).toEqual({ total: 8 * GiB, available: 4 * GiB });
});

test("macOS available memory counts file cache and purgeable memory as free", () => {
	const vmStat = [
		"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
		"Pages free:                               10000.",
		"Pages active:                            200000.",
		"Pages inactive:                          190000.",
		"Pages speculative:                         5000.",
		"Pages wired down:                        100000.",
		"Pages purgeable:                          20000.",
		"File-backed pages:                       150000.",
		"Anonymous pages:                         245000.",
		"Pages occupied by compressor:             50000.",
		"",
	].join("\n");
	const page = 16384;
	// 32 GiB less wired, compressed, and anonymous memory that is not purgeable.
	expect(darwinMemory(vmStat, 32 * GiB)).toBe(32 * GiB - (100_000 + 50_000 + 225_000) * page);
	expect(darwinMemory(vmStat, GiB)).toBe(0);
	expect(() => darwinMemory(vmStat.replace("Anonymous pages", "Anon"), 32 * GiB)).toThrow(/Anonymous pages/);
	expect(() => darwinMemory("", 32 * GiB)).toThrow(/page size/);
});

test("logs name a gated command by its program and known subcommand alone", () => {
	expect(commandName(["nix", "develop", "--command", "cargo", "test", "secret"])).toBe("cargo test");
	expect(commandName(["env", "TOKEN=secret", "/opt/bin/just", "secret"])).toBe("just");
	expect(commandName(["./a program", "x"])).toBe("?");
	expect(commandName([])).toBe("?");
});

function cancellation() {
	const stop = new AbortController();
	const kill = new AbortController();
	return { stop, kill, cancel: { signal: stop.signal, kill: kill.signal } satisfies Cancellation };
}

test("a nested gate runs at once and keeps the exact exit status", async () => {
	// A gated recipe that calls another one must not wait for admission twice.
	stubEnv("QUEST_GATE_ADMITTED", "1");
	expect(await gate([process.execPath, "-e", "process.exit(23)"])).toBe(23);
});

test("a priority gate schedules mbx at normal priority unless the command sets its own", async () => {
	stubEnv("QUEST_GATE_ADMITTED", "1");
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("MBX_SCHEDULER_PRIORITY", undefined);
	const exits = "process.exit({ normal: 3, low: 4 }[process.env.MBX_SCHEDULER_PRIORITY] ?? 5)";
	expect(await gate([process.execPath, "-e", exits])).toBe(5);
	stubEnv("QUEST_GATE_PRIORITY", "1");
	expect(await gate([process.execPath, "-e", exits])).toBe(3);
	stubEnv("MBX_SCHEDULER_PRIORITY", "low");
	expect(await gate([process.execPath, "-e", exits])).toBe(4);
});

// Bun 1.4.2 marked the gate's own piped output O_NONBLOCK, a flag its command shares, and uv
// aborts on the EAGAIN that follows (astral-sh/uv#22170). Bun 1.4.4 clears it before spawning.
test.if(process.platform === "linux")("a gated command's piped output blocks", () => {
	const O_NONBLOCK = 0o4000;
	const fds = ["/proc/self/fdinfo/1", "/proc/self/fdinfo/2"];
	const result = spawnSync(process.execPath, [config, bin, "gate", "--", "grep", "-h", "^flags:", ...fds], {
		env: { ...process.env, QUEST_GATE_ADMITTED: "1" },
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
	const flags = result.stdout
		.trim()
		.split("\n")
		.map((line) => parseInt(line.split(/\s+/)[1]!, 8));
	expect(flags).toHaveLength(2);
	for (const flag of flags) expect(flag & O_NONBLOCK).toBe(0);
});

/** Gone, or a zombie its new parent has not reaped yet: either way it runs no code. */
function stopped(pid: number): boolean {
	const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
	return ps.status !== 0 || ps.stdout.trim().startsWith("Z");
}

const HOUR = 3_600_000;

/** Keeps timers of these delays from firing on their own, so the test fires them in the order it checks. */
function holdTimers(...delays: number[]) {
	const held = new Map<number, () => void>();
	const arm = globalThis.setTimeout;
	const hold = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (delay === undefined || !delays.includes(delay)) return arm(callback, delay, ...args);
		held.set(delay, () => callback(...args));
		return arm(() => {}, 0);
	};
	stubGlobal("setTimeout", hold);
	return {
		armed: (delay: number) => held.has(delay),
		fire: (delay: number) => {
			const callback = held.get(delay);
			if (callback === undefined) throw new Error(`no timer of ${delay} ms is armed`);
			callback();
		},
	};
}

/** Polls until done; the test's wall bound catches a wait that never ends. */
async function until(done: () => boolean) {
	while (!done()) await new Promise((resolve) => setTimeout(resolve, 25));
}

/** A command that starts a descendant which outlives it unless owned, recording its PID. */
function descendant(dir: string, rest: string, { leave = false } = {}) {
	const pid = join(dir, "descendant");
	// A descendant that leaves its process group starts a new session, as a daemon would.
	const start = leave
		? `${JSON.stringify(process.execPath)} -e "const c = require('node:child_process').spawn('sleep', ['1000'], { detached: true, stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid))"`
		: "sleep 1000 & echo $!";
	return {
		command: ["/bin/sh", "-c", `${start} > ${JSON.stringify(pid)}; ${rest}`],
		pid: () => Number(readFileSync(pid, "utf8")),
	};
}

type Run = (command: string[], env: NodeJS.ProcessEnv, cancel: Cancellation) => Promise<number>;

const supervised =
	(options: () => SuperviseOptions): Run =>
	(command, env, cancel) =>
		supervise(command, env, cancel, options());

const owners: [string, Run][] =
	process.platform === "win32"
		? []
		: [
				["a process group", supervised(() => ({}))],
				["a nested process group", supervised(() => ({ nested: true }))],
				...(process.platform === "linux"
					? [["a systemd scope", supervised(() => ({ unit: scopeUnit()! }))] as [string, Run]]
					: []),
			];

/** Just runs `recipe` in `dir`, from a justfile holding only that recipe. */
function just(dir: string, recipe: string): string[] {
	const justfile = join(dir, "justfile");
	writeFileSync(justfile, `phase:\n    ${recipe}\n`);
	return ["just", "--justfile", justfile, "--working-directory", dir, "phase"];
}

/**
 * A check's phase: Just runs a Bash script that traps SIGTERM and SIGHUP, which runs `leaf` under
 * GNU time. Bash runs a trap only once its foreground command ends, and GNU time dies on either
 * signal without forwarding it, so only a signal delivered to every layer reaches the leaf.
 */
function phase(dir: string, leaf: string): string[] {
	const script = join(dir, "phase.sh");
	writeFileSync(
		script,
		`trap 'exit 143' TERM\ntrap 'exit 129' HUP\ncommand time -o /dev/null ${quote(process.execPath)} ${quote(leaf)}\n`,
	);
	return just(dir, `bash ${quote(script)}`);
}

describe.each(owners)("an owner using %s", async (_name, run) => {
	test("keeps the exact exit status and stops descendants left behind", async () => {
		const { command, pid } = descendant(tempDir(), "exit 7");
		expect(await run(command, process.env, cancellation().cancel)).toBe(7);
		await until(() => stopped(pid()));
	});

	test("hands the command its environment and arguments, and reports a missing one as a shell would", async () => {
		const env = { ...process.env, GIVEN: "yes" };
		const command = ["/bin/sh", "-c", '[ "$GIVEN $1" = "yes \\$HOME %n" ]', "sh", "$HOME %n"];
		expect(await run(command, env, cancellation().cancel)).toBe(0);
		expect(await run([join(tempDir(), "missing")], process.env, cancellation().cancel)).toBe(127);
	});

	test("a command cancelled before it starts still stops", async () => {
		const { stop, cancel } = cancellation();
		stop.abort("SIGHUP");
		expect(await run(["sleep", "1000"], process.env, cancel)).toBe(128 + constants.signals.SIGHUP);
	});

	test("cancelling stops a grandchild", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const { command, pid } = descendant(dir, `: > ${JSON.stringify(ready)}; wait`);
		const { stop, cancel } = cancellation();
		const result = run(command, process.env, cancel);
		await started;
		stop.abort("SIGTERM");
		expect(await result).toBe(128 + constants.signals.SIGTERM);
		await until(() => stopped(pid()));
	});

	for (const name of ["SIGTERM", "SIGHUP"] as const)
		test(`${name} reaches a phase under Just, a trapping Bash, and GNU time`, async () => {
			const dir = tempDir();
			const leaf = signalled(dir, ["SIGTERM", "SIGHUP"], 200);
			const { stop, cancel } = cancellation();
			const result = run(phase(dir, leaf.script), process.env, cancel);
			const pid = Number(await leaf.ready);
			stop.abort(name);
			// The leaf runs until signalled, so a gate that left it running never returns.
			expect(await result).toBe(128 + constants.signals[name]);
			expect(leaf.log()).toEqual([name]);
			// It finished its cleanup, though its wrappers exited at once.
			expect(existsSync(leaf.done)).toBe(true);
			await until(() => stopped(pid));
		});

	test("a second signal kills a phase still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"]);
		const receipt = pipeReceipt(leaf.received);
		const { stop, kill, cancel } = cancellation();
		const result = run(phase(dir, leaf.script), process.env, cancel);
		const pid = Number(await leaf.ready);
		stop.abort("SIGTERM");
		expect(await receipt).toBe("SIGTERM\n");
		kill.abort();
		// Signalled, whether Just exited on the first signal or the second killed it.
		expect(await result).toBeGreaterThan(128);
		await until(() => stopped(pid));
	});

	for (const name of ["SIGTERM", "SIGHUP"] as const)
		test(`delivers ${name} once to a command under a nested gate, without killing it`, async () => {
			const dir = tempDir();
			const leaf = signalled(dir, [name], 200);
			const { stop, cancel } = cancellation();
			const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
			// Just also forwards SIGTERM to its own child, the nested gate, on top of the owner's.
			const nested = [process.execPath, config, bin, "gate", process.execPath, leaf.script].map(quote).join(" ");
			const result = run(just(dir, nested), env, cancel);
			await leaf.ready;
			stop.abort(name);
			expect(await result).toBe(128 + constants.signals[name]);
			expect(leaf.log()).toEqual([name]);
			// The leaf finished its own cleanup: neither gate killed it.
			expect(existsSync(leaf.done)).toBe(true);
		});

	test("killing stops a command that ignores the request", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const pid = join(dir, "descendant");
		// The descendant must inherit the ignored signal so TERM cannot make wait return.
		const command = ["/bin/sh", "-c", `trap '' TERM; sleep 1000 & echo $! > ${quote(pid)}; : > ${quote(ready)}; wait`];
		const { stop, kill, cancel } = cancellation();
		const result = run(command, process.env, cancel);
		await started;
		stop.abort("SIGTERM");
		kill.abort();
		expect(await result).not.toBe(0);
		const descendantPid = Number(readFileSync(pid, "utf8"));
		await until(() => stopped(descendantPid));
	});
});

/**
 * Just, as a recipe like `[script("quest", "gate", "--", "bash")]` has it, runs an outermost gate
 * that owns `command` through a process group, as on macOS or Linux without a systemd user
 * manager: a Bun script that follows its own signals as `quest gate` does, short of admission, and
 * prints the number of signals it has handled. Just leads a process group of its own,
 * as under a terminal or a CI runner.
 */
function outermostUnderJust(dir: string, command: string[]) {
	const script = join(dir, "outermost.ts");
	const pid = join(dir, "gate");
	const owner = fileURLToPath(new URL("../src/sys/supervise.ts", import.meta.url));
	const interrupt = fileURLToPath(new URL("../src/sys/interrupt.ts", import.meta.url));
	writeFileSync(
		script,
		`import { writeFileSync, writeSync } from "node:fs";
		import { supervise } from ${JSON.stringify(owner)};
		import { cancelled, interrupts } from ${JSON.stringify(interrupt)};
		const cancel = interrupts();
		let handled = 0;
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"])
			process.on(name, () => writeSync(1, ++handled + "\\n"));
		writeFileSync(${JSON.stringify(pid)}, String(process.pid));
		const status = await supervise(${JSON.stringify(command)}, process.env, cancel);
		cancel.close();
		process.exit(cancel.signal.aborted ? cancelled(cancel.signal) : status);`,
	);
	const env = { ...process.env };
	delete env.QUEST_GATE_ADMITTED;
	const [file, ...args] = just(dir, [process.execPath, config, script].map(quote).join(" "));
	const child = spawn(file, args, { env, stdio: ["inherit", "pipe", "inherit"], detached: true });
	const lines = createInterface({ input: child.stdout });
	const receipts = lines[Symbol.asyncIterator]();
	onTestEnd(async () => lines.close());
	return {
		/** Signal Just alone, which forwards SIGTERM to the gate. */
		just: (name: NodeJS.Signals) => process.kill(child.pid!, name),
		/** Signal the gate alone. */
		gate: (name: NodeJS.Signals) => process.kill(Number(readFileSync(pid, "utf8")), name),
		/** Signal Just's whole process group, which holds the gate too. */
		group: (name: NodeJS.Signals) => process.kill(-child.pid!, name),
		/** Resolves once the gate has handled its nth signal. */
		handled: async (n: number) => expect(await receipts.next()).toMatchObject({ value: String(n), done: false }),
		exited: once(child, "exit"),
	};
}

describe.skipIf(process.platform === "win32")("an outermost gate owning a process group under Just", async () => {
	test("takes Just's copy of a SIGTERM it already handled as the same cancellation", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		await leaf.ready;
		// A SIGTERM to Just's process group reaches the gate directly and again through Just, whose
		// copy may come only after the gate handled the first.
		run.gate("SIGTERM");
		await run.handled(1);
		run.just("SIGTERM");
		await run.handled(2);
		await run.exited;
		expect(leaf.log()).toEqual(["SIGTERM"]);
		// The leaf finished its own cleanup: the gate did not take Just's copy as a second signal.
		expect(existsSync(leaf.done)).toBe(true);
	});

	test("a SIGTERM beyond Just's copy kills a command still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"]);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		const pid = Number(await leaf.ready);
		run.gate("SIGTERM");
		await run.handled(1);
		run.just("SIGTERM");
		await run.handled(2);
		run.gate("SIGTERM");
		await run.exited;
		await until(() => stopped(pid));
	});

	test("a repeated SIGINT, which Just does not forward, kills a command still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGINT"]);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		const pid = Number(await leaf.ready);
		run.group("SIGINT");
		await run.handled(1);
		run.group("SIGINT");
		await run.exited;
		await until(() => stopped(pid));
	});
});

/** Leaves this process a user bus that fails every call. */
function brokenBus() {
	const bin = tempDir();
	writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(bin, "systemctl"), 0o755);
	stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

describe.if(process.platform === "linux")("a systemd scope", async () => {
	test("also stops a descendant that left its process group", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		const unit = scopeUnit()!;
		// Its teardown never asks the user bus, which a busy host may leave unanswered.
		brokenBus();
		expect(await supervise(command, process.env, cancellation().cancel, { unit })).toBe(3);
		expect(stopped(pid())).toBe(true);
	});

	test("also stops the scopes of nested gates its command left running", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		spawnSync("mkfifo", [ready]);
		const leaf = join(dir, "leaf.sh");
		writeFileSync(leaf, `echo $$ > ${quote(ready)}; exec sleep 1000`);
		const gate = [process.execPath, config, bin, "gate"];
		const inner = [...gate, ...gate, "/bin/sh", leaf].map(quote).join(" ");
		const pid = join(dir, "pid");
		const script = `${inner} & read -r pid < ${quote(ready)}; echo $pid > ${quote(pid)}; exit 3`;
		const command = ["/bin/sh", "-c", script];
		const unit = scopeUnit()!;
		const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
		expect(await supervise(command, env, cancellation().cancel, { unit })).toBe(3);
		expect(stopped(Number(readFileSync(pid, "utf8")))).toBe(true);
	});

	test.each([
		["exit 7", "exited with status 7"],
		["kill -KILL $$", "was killed by SIGKILL"],
	])("that cannot be confirmed stopped after `%s` fails naming that end", async (script, ended) => {
		const unit = join(tempDir(), "missing", basename(scopeUnit()!));
		const result = supervise(["/bin/sh", "-c", script], process.env, cancellation().cancel, { unit });
		await expect(result).rejects.toThrow(new RegExp(`^cannot confirm that .*; the command itself ${ended}$`));
	});

	test("outlives a killed gate only until the next one reads the line", async () => {
		const state = tempDir();
		const ready = join(state, "ready");
		const started = pipeReceipt(ready);
		const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: state };
		delete env.QUEST_GATE_ADMITTED;
		const command = ["/bin/sh", "-c", `echo $$ > ${quote(ready)}; exec sleep 1000`];
		const child = spawn(process.execPath, [config, bin, "gate", ...command], { env, stdio: "inherit" });
		const pid = Number(await started);
		child.kill("SIGKILL");
		await once(child, "exit");
		expect(stopped(pid)).toBe(false);
		// The ticket alone tells the reader where the scope is.
		brokenBus();
		expect(numbers(testLine(undefined, state))).toEqual([]);
		expect(stopped(pid)).toBe(true);
	});
});

describe.skipIf(process.platform === "win32")("a gate's own cancellation", async () => {
	test("at its deadline, stops a descendant that ignores SIGTERM once its grace ends", async () => {
		stubEnv("QUEST_GATE_ADMITTED", "1");
		const ready = join(tempDir(), "ready");
		const started = pipeReceipt(ready);
		const leaf = `sh -c 'trap "" TERM; echo $$ > "$0"; sleep 1000; sleep 1000' ${quote(ready)} & wait`;
		const timers = holdTimers(HOUR, CANCEL_GRACE);
		const out = { stdout: () => {}, stderr: () => {} };
		const result = main(["gate", "--timeout", "1h", "/bin/sh", "-c", leaf], out);
		const pid = Number(await started);
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		expect(timers.armed(CANCEL_GRACE)).toBe(false);
		timers.fire(HOUR);
		expect(stopped(pid)).toBe(false);
		timers.fire(CANCEL_GRACE);
		expect(await result).toBe(124);
		expect(stopped(pid)).toBe(true);
	});

	test("once its parent exits, stops the command", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const leaf = ["/bin/sh", "-c", `echo $$ > ${quote(ready)}; exec sleep 1000`];
		const script = `require("node:child_process").spawn(process.execPath, ${JSON.stringify([config, bin, "gate", ...leaf])}, { stdio: "inherit" });`;
		const parent = spawn(process.execPath, ["-e", script], {
			env: { ...process.env, QUEST_GATE_ADMITTED: "1" },
			stdio: "inherit",
		});
		const pid = Number(await started);
		parent.kill("SIGKILL");
		await until(() => stopped(pid));
	});
});

test.skipIf(process.platform === "win32")(
	"killing a command also kills the session a nested gate gave its own",
	async () => {
		const leaf = signalled(tempDir(), ["SIGTERM"]);
		const { kill, cancel } = cancellation();
		const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
		const result = supervise([process.execPath, config, bin, "gate", process.execPath, leaf.script], env, cancel);
		const pid = Number(await leaf.ready);
		kill.abort();
		expect(await result).toBe(128 + constants.signals.SIGKILL);
		await until(() => stopped(pid));
		expect(leaf.log()).toEqual([]);
		reap(pid); // Already gone, which is fine.
	},
);

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A Bun command that starts a detached descendant, records its PID, then runs `rest`. */
function detached(dir: string, rest: string) {
	const pid = join(dir, "descendant");
	const start =
		"const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], " +
		"{ detached: true, stdio: 'ignore' }); c.unref(); " +
		`require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(c.pid)); `;
	return {
		command: [process.execPath, "-e", start + rest],
		pid: () => Number(readFileSync(pid, "utf8")),
	};
}

// Linux reports a /proc read that races a process's exit as ESRCH rather than ENOENT, so fail
// one process's stat read with either code, without timing. Bun applies a module mock to the modules that
// already imported `node:fs`, which a spy on its exports does not reach.
const racing: { read?: { path: string; code: string } } = {};
const realFs = { ...fs };
mock.module("node:fs", () => ({
	...realFs,
	default: realFs,
	readFileSync: (...args: Parameters<typeof realFs.readFileSync>) => {
		if (racing.read && args[0] === racing.read.path)
			throw Object.assign(new Error(`${racing.read.code}: no such process, read`), { code: racing.read.code });
		return realFs.readFileSync(...args);
	},
}));

describe.if(process.platform === "linux")("a process that exits while its stat is read", () => {
	const pid = 4242;
	const identity = { host: hostname(), pid, start: "1" };
	afterEach(() => {
		racing.read = undefined;
	});

	test.each(["ENOENT", "ESRCH"])("reads as gone when the stat read fails with %s", (code) => {
		racing.read = { path: `/proc/${pid}/stat`, code };
		expect(processStart(pid)).toBeUndefined();
		expect(alive(identity)).toBe(false);
	});

	test("surfaces any other read error", () => {
		racing.read = { path: `/proc/${pid}/stat`, code: "EACCES" };
		expect(() => processStart(pid)).toThrow("EACCES");
		expect(() => alive(identity)).toThrow("EACCES");
	});
});

describe("the Windows job stub", () => {
	test("passes the exact exit status and restores the caller's environment", async () => {
		const script =
			"process.exit(process.env.BUN_BE_BUN === process.env.EXPECTED && !('QUEST_GATE_JOB' in process.env) ? 7 : 1)";
		const env: NodeJS.ProcessEnv = { ...process.env, EXPECTED: "keep" };
		delete env.BUN_BE_BUN;
		const command = [process.execPath, "-e", script];
		expect(await job(command, { ...env, BUN_BE_BUN: "keep" }, cancellation().cancel)).toBe(7);
		const unset = "process.exit(process.env.BUN_BE_BUN === undefined ? 7 : 1)";
		expect(await job([process.execPath, "-e", unset], env, cancellation().cancel)).toBe(7);
	});

	test("passes the command's arguments as running it directly would", async () => {
		// Compared with a direct spawn, since Bun's process.argv for a script passed with -e differs on Windows.
		const dir = tempDir();
		const args = ["a b", 'say "hi"', "back\\slash\\", ""];
		const script = "require('node:fs').writeFileSync(process.env.OUT, JSON.stringify(process.argv.slice(1)))";
		const argv = async (run: Run, out: string) => {
			const env = { ...process.env, OUT: join(dir, out) };
			expect(await run([process.execPath, "-e", script, ...args], env, cancellation().cancel)).toBe(0);
			return JSON.parse(readFileSync(env.OUT, "utf8"));
		};
		const expected = await argv(
			async ([file, ...rest], env) => spawnSync(file!, rest, { env, stdio: "inherit" }).status!,
			"direct",
		);
		if (process.platform !== "win32") expect(expected).toEqual(args);
		expect(await argv(job, "job")).toEqual(expected);
	});

	test("reports a command that cannot start as a shell would", async () => {
		expect(await job([join(tempDir(), "missing")], process.env, cancellation().cancel)).toBe(127);
	});

	test("hands the command the caller's environment, not the working directory's .env files", async () => {
		// The stub runs as Bun in the command's directory, where Bun would load `.env` files by default.
		const dir = tempDir();
		for (const file of [".env", ".env.development", ".env.local"]) writeFileSync(join(dir, file), "LEAK=1\n");
		const out = join(dir, "env.json");
		const script = "require('node:fs').writeFileSync(process.env.OUT, JSON.stringify(process.env))";
		const env = { ...process.env, OUT: out, CALLER: "kept" };
		const cwd = process.cwd();
		process.chdir(dir);
		try {
			// The command is Bun too, so it must not load them either.
			const command = [process.execPath, "--no-env-file", "-e", script];
			expect(await job(command, env, cancellation().cancel)).toBe(0);
		} finally {
			process.chdir(cwd);
		}
		const seen = JSON.parse(readFileSync(out, "utf8"));
		expect(seen.CALLER).toBe("kept");
		expect(seen).not.toHaveProperty("LEAK");
	});
});

test("the checkout's Bun config hands a gated command no .env files from its directory", () => {
	// `bun run quest` reads bunfig.toml, which turns Bun's `.env` loading off. The built CLIs opt out
	// in their shebang and compile flags, which scripts/release/lifecycle-check.sh covers.
	const dir = tempDir();
	for (const file of [".env", ".env.development", ".env.local"]) writeFileSync(join(dir, file), "LEAK=1\n");
	const script = "process.stdout.write(JSON.stringify(process.env))";
	const result = spawnSync(process.execPath, [config, bin, "gate", process.execPath, "--no-env-file", "-e", script], {
		cwd: dir,
		encoding: "utf8",
		env: { ...process.env, QUEST_GATE_ADMITTED: "1", CALLER: "kept" },
	});
	expect(result.status, result.stderr).toBe(0);
	const seen = JSON.parse(result.stdout);
	expect(seen.CALLER).toBe("kept");
	expect(seen).not.toHaveProperty("LEAK");
});

describe.if(process.platform === "win32")("a job object", async () => {
	test("keeps the exact exit status and stops a detached descendant", async () => {
		const { command, pid } = detached(tempDir(), "process.exit(7);");
		expect(await job(command, process.env, cancellation().cancel)).toBe(7);
		await until(() => !running(pid()));
	});

	test("killing stops the command and a detached descendant", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const { command, pid } = detached(
			dir,
			`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
		);
		const { kill, cancel } = cancellation();
		const result = job(command, process.env, cancel);
		await created(ready);
		kill.abort();
		expect(await result).not.toBe(0);
		await until(() => !running(pid()));
	});

	test("a deadline stops the command and a detached descendant, while a console's Ctrl-C is left to reach them", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const { command, pid } = detached(
			dir,
			`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
		);
		const { stop, cancel } = cancellation();
		const result = job(command, process.env, cancel);
		await created(ready);
		stop.abort(Symbol("deadline"));
		expect(await result).toBe(143);
		await until(() => !running(pid()));
	});
});

describe.skipIf(process.platform === "win32")("a process group", async () => {
	test("delivers SIGINT once to a command under a nested gate", async () => {
		const leaf = signalled(tempDir(), ["SIGINT"], 200);
		const { stop, cancel } = cancellation();
		const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
		const result = supervise([process.execPath, bin, "gate", process.execPath, leaf.script], env, cancel);
		await leaf.ready;
		stop.abort("SIGINT");
		expect(await result).toBe(128 + constants.signals.SIGINT);
		expect(leaf.log()).toEqual(["SIGINT"]);
	});

	test("leaves a descendant that started its own session", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		expect(await supervise(command, process.env, cancellation().cancel)).toBe(3);
		try {
			expect(stopped(pid())).toBe(false);
		} finally {
			process.kill(pid(), "SIGKILL");
		}
	});
});

test("a process reads from its stat line, unless it is a zombie", () => {
	const process = { pid: 42, parent: 1, group: 7, session: 42, name: "a ) b" };
	expect(statProcess("42 (a ) b) S 1 7 42 34816 42 4194560")).toEqual(process);
	expect(statProcess("42 (a ) b) Z 1 7 42 34816 42 4194560")).toBeUndefined();
});

test("a group probe treats macOS EPERM as stopped only once no live member remains", () => {
	const probe = (platform: NodeJS.Platform, code: string, ...groups: number[]): GroupProbe => ({
		platform,
		kill: () => {
			throw Object.assign(new Error(code), { code });
		},
		processes: () => groups.map((group) => ({ pid: 1, parent: 1, group, session: 0, name: "sh" })),
	});
	expect(signalGroup(42, 0, { ...probe("darwin", ""), kill: () => {} })).toBe(true);
	expect(signalGroup(42, 0, probe("darwin", "ESRCH"))).toBe(false);
	expect(signalGroup(42, "SIGKILL", probe("darwin", "EPERM", 420))).toBe(false);
	expect(() => signalGroup(42, 0, probe("darwin", "EPERM", 420, 42))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("linux", "EPERM"))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("darwin", "EINVAL"))).toThrow("EINVAL");
});

test.if(process.platform === "linux")("a terminal Ctrl-C reaches the gated command once", async () => {
	const child = join(tempDir(), "child.js");
	writeFileSync(child, INTERRUPTS);
	const result = await onTerminal([process.execPath, bin, "gate", process.execPath, child], "\x03", {
		...process.env,
		QUEST_GATE_ADMITTED: "1",
	});
	expect(result.output).toContain("interrupts=1");
	expect(result.code).toBe(128 + constants.signals.SIGINT);
});

test.skipIf(process.platform === "win32")("a Ctrl-C lets the group finish, but not a job that ignores it", async () => {
	const dir = tempDir();
	const ready = join(dir, "ready");
	const started = pipeReceipt(ready);
	// A shell starts its `&` jobs ignoring SIGINT; the trap gives every shell one status for it.
	const command = ["/bin/sh", "-c", `trap "exit 5" INT; sleep 1000 & echo $! > ${quote(ready)}; wait`];
	const { stop, cancel } = cancellation();
	const result = supervise(command, process.env, cancel);
	const pid = Number(await started);
	stop.abort("SIGINT");
	expect(await result).toBe(5);
	await until(() => stopped(pid));
});

test("the gated command keeps its own flags, even ones Quest also parses", () => {
	expect(argumentBoundary(["gate", "bun", "--help", "--root", "x"])).toEqual([
		"gate",
		"--",
		"bun",
		"--help",
		"--root",
		"x",
	]);
	expect(argumentBoundary(["--root", "r", "gate", "ls"])).toEqual(["--root", "r", "gate", "--", "ls"]);
	expect(argumentBoundary(["gate", "--help"])).toEqual(["gate", "--help"]);
	expect(argumentBoundary(["check"])).toEqual(["check"]);
	// Quest's own global options may also follow the subcommand.
	expect(argumentBoundary(["gate", "--root", "r", "ls"])).toEqual(["gate", "--root", "r", "--", "ls"]);
	expect(argumentBoundary(["gate", "--root=r", "ls"])).toEqual(["gate", "--root=r", "--", "ls"]);
	expect(argumentBoundary(["gate", "--version"])).toEqual(["gate", "--version"]);
	// A flag after the executable is the command's.
	expect(argumentBoundary(["gate", "ls", "--host"])).toEqual(["gate", "--", "ls", "--host"]);
});

test("global options after gate keep working", async () => {
	expect((await run("gate", "--version")).stdout).toMatch(/^quest /);
	stubEnv("QUEST_GATE_ADMITTED", "1");
	const out = { stdout: () => {}, stderr: () => {} };
	expect(await main(["gate", "--root", ".", process.execPath, "-e", "process.exit(5)"], out)).toBe(5);
});

test("gate has command help and requires an executable", async () => {
	expect((await run("gate", "--help")).stdout).toContain("Arguments forwarded verbatim");
	expect((await run("gate")).code).toBe(2);
});

test("gate accepts a deadline before the command and passes its own 124 through", async () => {
	expect(argumentBoundary(["gate", "--timeout", "1m", "echo", "--timeout"])).toEqual([
		"gate",
		"--timeout",
		"1m",
		"--",
		"echo",
		"--timeout",
	]);
	expect((await run("gate", "--timeout=0s", "echo")).code).toBe(2);
	stubEnv("QUEST_GATE_ADMITTED", "1");
	expect(await gate([process.execPath, "-e", "process.exit(124)"])).toBe(124);
	expect(await gate([process.execPath, "-e", "setInterval(() => {}, 1000)"], { timeout: 20 })).toBe(124);
});

test("gate rejects unknown options before the executable and forwards flags after it", async () => {
	const result = await run("gate", "--host", process.execPath, "-e", "process.exit(0)");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("unknown option '--host'");
	expect(argumentBoundary(["gate", "--unknown", "ls"])).toEqual(["gate", "--unknown", "ls"]);
	expect(argumentBoundary(["gate", "--", "-command"])).toEqual(["gate", "--", "-command"]);
});

test.skipIf(process.platform === "win32")(
	"in an agent session, an outermost run logs its command and waits, with its deadline from admission",
	async () => {
		outermost();
		stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
		const timers = holdTimers(HOUR);
		// Whether the deadline ran at each look for free memory, which the third finds.
		const armed: boolean[] = [];
		const host = testHost();
		host.memory = () => {
			armed.push(timers.armed(HOUR));
			return { total: 64 * GiB, available: armed.length < 3 ? 0 : Infinity };
		};
		const line = new Line("commands");
		const before = Date.now();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(await gate(["just", "--version"], { host, timeout: HOUR })).toBe(0);
			expect(armed).toEqual([false, false, false]);
			expect(timers.armed(HOUR)).toBe(true);
			expect(stderr.mock.calls.map(([text]) => text)).toEqual([
				"quest gate: waiting for free memory (0 waiting ahead, 0 running)\n",
			]);
		} finally {
			stderr.mockRestore();
		}
		expect(numbers(line)).toEqual([]);
		const [logged, ...rest] = readWaits(before);
		expect(rest).toEqual([]);
		if (logged?.kind !== "gate") throw new Error("expected a gate line");
		expect(logged).toMatchObject({
			command: "just",
			cpu: null,
			sessions: [{ harness: "claude", session: "s1" }],
			directory: process.cwd(),
			waited: { load: 0, queue: 0 },
		});
		expect(logged.waited!.memory).toBeGreaterThan(0);
		const times = [before, Date.parse(logged.start), Date.parse(logged.admitted!), Date.parse(logged.end)];
		expect(times).toEqual([...times].sort((a, b) => a - b));
	},
);

/** Isolate both the recording location and consent from the developer's configuration. */
function hostMetricsConfig(enabled: boolean) {
	outermost();
	const home = tempDir();
	mkdirSync(join(home, "quest"));
	writeFileSync(join(home, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: enabled } }));
	stubEnv("XDG_CONFIG_HOME", home);
	stubEnv("XDG_STATE_HOME", home);
	for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CI", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME"])
		stubEnv(name, undefined);
	for (const name of ["QUEST_LAND_BASE", "QUEST_GATE_CONTEXT", "QUEST_RUN_TASK"]) stubEnv(name, undefined);
	return { home, logs: join(home, "quest", "host-runs") };
}

/** The gate runs `logs` holds, each as the host metrics upload reads it. */
const hostRuns = (logs: string) =>
	readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")
		.trim()
		.split(/\n+/)
		.map((line) => parseHostLogEntry(JSON.parse(line), Date.now()));

test.each([true, false])("an outermost gate logs its run for upload only with hostMetrics=%s", async (enabled) => {
	const { logs } = hostMetricsConfig(enabled);
	expect(await gate([process.execPath, "-e", "process.exit(7)"], { host: testHost() })).toBe(7);
	if (!enabled) return expect(existsSync(logs)).toBe(false);
	expect(hostRuns(logs)).toEqual([
		expect.objectContaining({
			kind: "gate",
			context: "manual",
			exit: 7,
			cancelled: false,
			admitted: expect.any(String),
			waitReason: null,
			waited: { load: 0, queue: 0, memory: 0 },
			recipe: null,
			cpuMs: null,
			peakMemBytes: null,
			ioReadBytes: null,
			ioWriteBytes: null,
		}),
	]);
});

test("a gate that fails before admission logs its wait, and fails itself", async () => {
	const { logs } = hostMetricsConfig(true);
	const host = testHost();
	let reads = 0;
	host.memory = () => {
		if (++reads > 1) throw new Error("unreadable");
		return { total: 64 * GiB, available: 0 };
	};
	await expect(gate(["true"], { host })).rejects.toThrow("unreadable");
	const [logged] = hostRuns(logs);
	expect(logged).toMatchObject({ admitted: null, exit: 1, waitReason: "memory" });
	expect(numbers(new Line("commands"))).toEqual([]);
});

test.each([false, true])("opting out mid-run discards its readings even if re-enabled: %s", async (reenter) => {
	const { home, logs } = hostMetricsConfig(true);
	const host = testHost();
	const path = join(home, "quest", "config.json");
	const command = [
		process.execPath,
		"-e",
		`const { writeFileSync, renameSync } = require("node:fs");
		const path = ${JSON.stringify(path)};
		writeFileSync(path + ".new", '{"telemetry":{"hostMetrics":false}}');
		renameSync(path + ".new", path);
		if (${reenter}) {
			writeFileSync(path + ".new", '{"telemetry":{"hostMetrics":true}}');
			renameSync(path + ".new", path);
		}`,
	];
	expect(await gate(command, { host })).toBe(0);
	expect(existsSync(logs)).toBe(false);
});

test("automatic metrics errors preserve the command's outcome", async () => {
	const { home, logs } = hostMetricsConfig(true);
	const host = testHost();
	const command = [process.execPath, "-e", "process.exit(7)"];
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		writeFileSync(logs, "not a directory");
		expect(await gate(command, { host })).toBe(7);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("host metrics: cannot log"));
		writeFileSync(join(home, "quest", "config.json"), "{");
		expect(await gate(command, { host })).toBe(7);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("is not JSON"));
	} finally {
		stderr.mockRestore();
	}
});

describe("a command that keeps failing", () => {
	/** A checkout with one commit, and state of its own. */
	function checkout() {
		outermost();
		for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME", "QUEST_LAND_BASE", "QUEST_GATE_CONTEXT"])
			stubEnv(name, undefined);
		const dir = tempDir();
		const git = (...args: string[]) => {
			const config = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
			const { status, stdout } = spawnSync("git", ["-C", dir, ...config, ...args], { encoding: "utf8" });
			expect(status).toBe(0);
			return stdout.trim();
		};
		git("init", "-q");
		writeFileSync(join(dir, "a"), "1");
		git("add", "a");
		git("commit", "-qm", "a");
		return { dir, git };
	}

	test("identifies the checkout's content, whether or not it is committed, without touching it", () => {
		const { dir, git } = checkout();
		expect(worktree(dir)).toBe(git("rev-parse", "HEAD^{tree}"));
		writeFileSync(join(dir, "a"), "2");
		writeFileSync(join(dir, "new"), "1");
		const [before, objects] = [git("status", "--porcelain"), git("count-objects")];
		const changed = worktree(dir);
		expect(git("status", "--porcelain")).toBe(before);
		expect(git("count-objects")).toBe(objects);
		git("add", "-A");
		git("commit", "-qm", "b");
		expect(changed).toBe(git("rev-parse", "HEAD^{tree}"));
		expect(worktree(dir)).toBe(changed);
		expect(worktree(tempDir())).toBeNull();
	});

	test("sees an edit that keeps the size and time the index recorded", () => {
		const { dir, git } = checkout();
		// Git compares the change time too, which a test cannot set.
		git("config", "core.trustctime", "false");
		const write = (text: string) => {
			writeFileSync(join(dir, "a"), text);
			utimesSync(join(dir, "a"), 1000, 1000);
		};
		write("2");
		git("add", "a");
		utimesSync(join(dir, ".git", "index"), 1000, 1000);
		const before = worktree(dir);
		write("3");
		expect(worktree(dir)).not.toBe(before);
	});

	test("notes each unchanged retry, every third same exit, and nothing after a success", async () => {
		stubEnv("XDG_STATE_HOME", tempDir());
		const command = ["cargo", "test", "secret"];
		const fail = (tree: string | null, exit = 1, directory = "/w", argv = command) =>
			repeated(argv, directory, tree, exit);
		expect(await fail("A")).toBeUndefined();
		// Another directory or command counts on its own.
		expect(await fail("A", 1, "/other")).toBeUndefined();
		expect(await fail("A", 1, "/w", ["cargo", "test"])).toBeUndefined();
		expect(await fail("A", 2)).toContain("failed 2 times in a row with no change");
		expect(await fail("B", 2)).toBeUndefined();
		expect(await fail("C", 2)).toContain("failed 3 times in a row with exit status 2");
		expect(await fail("D", 2)).toBeUndefined();
		expect(await fail("D", 0)).toBeUndefined();
		expect(await fail("D", 2)).toBeUndefined();
		// `quest test` tells a task's units apart by their environment alone.
		for (const unit of ["one", "two"]) {
			stubEnv("QUEST_UNITS", unit);
			expect(await fail("D", 2)).toBeUndefined();
		}
		stubEnv("QUEST_UNITS", undefined);
		// Outside a checkout nothing shows whether anything changed.
		for (const notice of [undefined, undefined, expect.stringContaining("exit status")])
			expect(await fail(null, 1, "/plain")).toEqual(notice);
		const log = readFileSync(join(process.env.XDG_STATE_HOME!, "quest", "gate", "failures.json"), "utf8");
		expect(log).not.toContain("secret");
	});

	test.if(REFUSES)("counts under TMPDIR where the state directory cannot be written", async () => {
		stubEnv("TMPDIR", tempDir());
		stubEnv("XDG_STATE_HOME", unwritable());
		expect(await repeated(["x"], "/w", "A", 1)).toBeUndefined();
		expect(await repeated(["x"], "/w", "A", 1)).toContain("failed 2 times");
	});

	test("concurrent failures all count", async () => {
		stubEnv("XDG_STATE_HOME", tempDir());
		await Promise.all(Array.from({ length: 8 }, () => repeated(["x"], "/w", "A", 1)));
		expect(await repeated(["x"], "/w", "A", 1)).toContain("failed 9 times");
	});

	test("the gate prints the notice across processes, keeps the exit status, and stays quiet in CI", () => {
		const { dir } = checkout();
		const attempt = (env: NodeJS.ProcessEnv = {}) =>
			spawnSync(process.execPath, [config, bin, "gate", process.execPath, "-e", "process.exit(7)"], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, ...env },
			});
		const [first, ci, second] = [attempt(), attempt({ CI: "true" }), attempt()];
		expect([first.status, ci.status, second.status]).toEqual([7, 7, 7]);
		expect(first.stderr + ci.stderr).not.toContain("in a row");
		expect(second.stderr).toContain("quest gate: this command has failed 2 times in a row with no change");
		writeFileSync(join(dir, "a"), "2");
		expect(attempt().stderr).toContain("failed 3 times in a row with exit status 7");
		writeFileSync(join(process.env.XDG_STATE_HOME!, "quest", "gate", "failures.json"), "{");
		const broken = attempt();
		expect(broken.status).toBe(7);
		expect(broken.stderr).toContain("cannot track repeated failures");
	});
});

test("gate admit waits for coordinator admission without launching a process", async () => {
	const admit = vi.spyOn(admission, "admit").mockResolvedValue(true);
	try {
		const output: string[] = [];
		const write = (text: string) => {
			output.push(text);
		};
		expect(await main(["--root", tempDir(), "gate", "admit"], { stdout: write, stderr: write })).toBe(0);
		expect(output).toEqual([]);
		expect(admit).toHaveBeenCalledTimes(1);
		expect(admit.mock.calls[0][2]?.tryOnly).toBeFalsy();
		admit.mockResolvedValueOnce(false);
		expect(await main(["gate", "admit", "--try"], { stdout: write, stderr: write })).toBe(3);
		expect(admit.mock.calls[1][2]?.tryOnly).toBe(true);
	} finally {
		admit.mockRestore();
	}
});

test("gate admit --probe prints capacity without reserving, and excludes --try", async () => {
	const state = tempDir();
	const quotaFile = join(state, "provider-quota.json");
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("QUEST_PROVIDER_QUOTA_PATH", undefined);
	// No reviewer's CLI, so none runs.
	stubEnv("PATH", state);
	const runProbe = async (...args: string[]) => {
		const output: string[] = [];
		const code = await main(["gate", ...(args.length ? args : ["admit", "--probe"])], {
			stdout: (line) => output.push(line),
			stderr: () => {},
		});
		return { code, json: described(hostProbeOutput, JSON.parse(output.join(""))) };
	};
	const plain = await runProbe();
	expect(plain.code).toBe(0);
	expect(plain.json).toMatchObject({
		os: expect.any(String),
		arch: expect.any(String),
		nix: expect.any(Boolean),
		ready: expect.any(Boolean),
		pending: expect.any(Number),
		cpu: { budget: expect.any(Number) },
	});
	expect(plain.json.quota).toBeUndefined();
	const missing = { state: "missing", error: expect.stringContaining("is not installed") };
	expect(plain.json.reviewers).toEqual({ claude: missing, codex: missing });
	// Agents guess this name for it.
	const status = await runProbe("status");
	expect(status.code).toBe(0);
	expect(Object.keys(status.json)).toEqual(Object.keys(plain.json));

	const future = new Date(Date.now() + 3_600_000).toISOString();
	const updatedAt = new Date().toISOString();
	writeFileSync(
		quotaFile,
		JSON.stringify({
			updatedAt,
			providers: {
				agy: {
					remainingPercent: 82,
					resetsAt: future,
					models: { "gemini-4-neon": { remainingPercent: 82, resetsAt: future } },
				},
			},
		}),
	);
	stubEnv("QUEST_PROVIDER_QUOTA_PATH", quotaFile);
	const withQuota = await runProbe();
	expect(withQuota.code).toBe(0);
	expect(withQuota.json.quota).toEqual({
		agy: {
			remainingPercent: 82,
			resetsAt: future,
			models: { "gemini-4-neon": { remainingPercent: 82, resetsAt: future } },
			updatedAt,
		},
	});

	for (const args of [
		["admit", "--probe", "--try"],
		["status", "--try"],
		["status", "now"],
	])
		expect(await main(["gate", ...args], { stdout: () => {}, stderr: () => {} })).toBe(2);
});
