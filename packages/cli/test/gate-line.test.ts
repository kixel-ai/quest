// The line gated commands wait in: slots, memory, priority, and owners that died.

import { afterEach, expect, test, vi } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admission } from "../src/ci/admission";
import {
	admissionBackoff,
	admit,
	blocked,
	COMMAND_MEMORY,
	cgroupMemory,
	cgroupMemoryPressure,
	commandName,
	darwinMemory,
	darwinPressure,
	type Host,
	LIGHT_MEMORY,
	linuxMemory,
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
import { main } from "../src/main";
import { REVIEWS } from "../src/review/models";
import { currentOwner, stopScope } from "../src/sys/supervise";
import { described, onTestEnd, tempDir } from "./fixture";
import { config, GiB, numbers, quote, REFUSES, STALLED, testHost, testLine, unwritable } from "./gate-shared";

afterEach(() => unstubAllEnvs());

const unwaited = () => ({ load: 0, memory: 0, queue: 0 });

test("admission backoff is short at the head, then grows with bounded jitter", () => {
	expect(admissionBackoff(0, () => 0)).toBe(250);
	expect(admissionBackoff(1, () => 1)).toBe(250);
	expect(admissionBackoff(2, () => 0)).toBe(375);
	expect(admissionBackoff(2, () => 1)).toBe(625);
	expect(admissionBackoff(100, () => 1)).toBe(2000);
});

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

test("a light command reserves only its own memory, waiting, growing, or starting", () => {
	const host = testHost({ slots: 8 });
	const light = { memory: LIGHT_MEMORY };
	const starts = (tickets: Ticket[], own: number, available: number) => {
		host.available = available;
		return blocked(host, tickets, own, 0) === undefined;
	};
	const need = (tickets: Ticket[], own: number, bytes: number) => {
		expect(starts(tickets, own, bytes)).toBe(true);
		expect(starts(tickets, own, bytes - 1)).toBe(false);
	};
	need([{ number: 1, ...light }], 1, LIGHT_MEMORY);
	need([{ number: 1, ...light }, { number: 2 }], 2, LIGHT_MEMORY + COMMAND_MEMORY);
	need([{ number: 1, ...light, admitted: 0 }, { number: 2 }], 2, LIGHT_MEMORY + COMMAND_MEMORY);
	need(
		[
			{ number: 1, admitted: 0 },
			{ number: 2, ...light },
		],
		2,
		LIGHT_MEMORY + COMMAND_MEMORY,
	);
	// No reservation exceeds what a small host asks of a full command.
	const small: Host = { ...host, memory: () => ({ total: 2 * GiB, available: GiB / 2 }) };
	expect(blocked(small, [{ number: 1, ...light }], 1, 0)).toBeUndefined();
	// It stays with the ticket once admitted, for the gates behind it.
	const line = testLine();
	const own = line.take(light);
	line.admit(own, light);
	expect(line.tickets()).toEqual([expect.objectContaining({ number: own, ...light })]);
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

test("a burst of direct takers converges on unique tickets", async () => {
	const state = tempDir();
	const log = join(state, "tickets");
	writeFileSync(log, "");
	const script = `
		import { appendFileSync } from "node:fs";
		import { Line } from ${quote(fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url)))};
		const line = new Line("burst");
		const ticket = line.take();
		appendFileSync(${quote(log)}, ticket + "\\n");
		await new Promise((resolve) => setTimeout(resolve, 50));
		line.release(ticket);
	`;
	const env = { ...process.env, XDG_STATE_HOME: state };
	const callers = Array.from({ length: 24 }, () =>
		spawn(process.execPath, [config, "-e", script], { env, stdio: "inherit" }),
	);
	expect(await Promise.all(callers.map(async (child) => (await once(child, "exit"))[0]))).toEqual(callers.map(() => 0));
	const tickets = readFileSync(log, "utf8").trim().split("\n").map(Number);
	expect(tickets).toHaveLength(callers.length);
	expect(new Set(tickets).size).toBe(callers.length);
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
	expect(() => linuxPressure(file)).toThrow("cannot read pressure");
	// The 15-CPU Mac of issue 2493.
	expect(darwinPressure([43.61, 30, 9], 15)).toEqual({ load1: 2.91, load5: 2 });
	if (process.platform === "win32") expect(thisHost.pressure()).toBeNull();
	if (process.platform === "darwin")
		expect(thisHost.pressure()).toEqual({ load1: expect.any(Number), load5: expect.any(Number) });
});

test("memory pressure is that of the cgroup commands run in, or without it the host's", () => {
	const root = tempDir();
	const stalls = (file: string, avg10: number) => {
		mkdirSync(join(root, dirname(file)), { recursive: true });
		writeFileSync(join(root, file), `some avg10=${avg10}.00 avg60=1.00 avg300=0.00 total=1\n`);
	};
	const read = (manager = "user") => cgroupMemoryPressure(root, manager, () => "/caller", join(root, "host"));
	expect(read()).toBeNull();
	stalls("host", 1);
	stalls("caller/memory.pressure", 2);
	mkdirSync(join(root, "user"));
	// The slice exists only while it holds something, and the caller's own cgroup is not where commands run.
	expect(read()).toEqual({ avg10: 1, avg60: 1 });
	stalls("user/background.slice/memory.pressure", 3);
	expect(read()).toEqual({ avg10: 3, avg60: 1 });
	expect(read("none")).toEqual({ avg10: 2, avg60: 1 });
});

test("a memory stall holds every command, a spike or a lower level both averages hold", () => {
	for (const [avg10, avg60, holds] of [
		[25, 0, true],
		[24.99, 14.99, false],
		[15, 15, true],
		[14.99, 90, false],
	] as const) {
		const host: Host = { ...testHost(), memoryPressure: () => ({ avg10, avg60 }) };
		for (const priority of [false, true])
			expect(blocked(host, [{ number: 1 }], 1, 0, priority)?.reason).toBe(holds ? "memory" : undefined);
	}
	expect(blocked({ ...testHost(), memoryPressure: () => null }, [{ number: 1 }], 1, 0)).toBeUndefined();
});

test("Linux has no memory available once memory and swap both near systemd-oomd's limits, never for full swap alone", () => {
	const meminfo = (available: number, swap: number, swapFree: number) =>
		`MemTotal: 1000 kB\nMemFree: 1 kB\nMemAvailable: ${available} kB\nSwapTotal: ${swap} kB\nSwapFree: ${swapFree} kB\n`;
	expect(linuxMemory(meminfo(200, 100, 20))).toBe(0);
	expect(linuxMemory(meminfo(201, 100, 0))).toBe(201 * 1024);
	expect(linuxMemory(meminfo(200, 100, 21))).toBe(200 * 1024);
	expect(linuxMemory(meminfo(200, 0, 0))).toBe(200 * 1024);
	expect(() => linuxMemory("MemTotal: 1000 kB\n")).toThrow("cannot read Linux's MemAvailable");
	// With none available, even a light command alone waits.
	expect(blocked(testHost({ available: 0 }), [{ number: 1, memory: LIGHT_MEMORY }], 1, 0)?.reason).toBe("memory");
});

test("a cap on the cgroup commands run in bounds their memory, whose file cache counts as free", () => {
	const root = tempDir();
	const files = (group: string, high: string, max: string) => {
		mkdirSync(join(root, group), { recursive: true });
		const stat = `anon ${2 * GiB}\ninactive_file ${GiB}\nactive_file ${GiB}\nshmem 5\n`;
		const contents = {
			"memory.high": high,
			"memory.max": max,
			"memory.current": String(6 * GiB),
			"memory.stat": stat,
		};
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
	// Swapped pages count as used, on top of the 4 GiB that is not file cache, and never as less file cache.
	const swap = (bytes: number) => writeFileSync(join(root, "container/memory.swap.current"), `${bytes}\n`);
	swap(3 * GiB);
	expect(cgroupMemory(root, "none", own).available).toBe(GiB);
	swap(5 * GiB);
	expect(cgroupMemory(root, "none", own).available).toBe(0);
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

test("admit waits for coordinator admission without launching a process", async () => {
	const admit = vi.spyOn(admission, "admit").mockResolvedValue(true);
	try {
		const output: string[] = [];
		const write = (text: string) => {
			output.push(text);
		};
		expect(await main(["--root", tempDir(), "admit"], { stdout: write, stderr: write })).toBe(0);
		expect(output).toEqual([]);
		expect(admit).toHaveBeenCalledTimes(1);
		expect(admit.mock.calls[0][2]?.tryOnly).toBeFalsy();
		admit.mockResolvedValueOnce(false);
		expect(await main(["admit", "--try"], { stdout: write, stderr: write })).toBe(3);
		expect(admit.mock.calls[1][2]?.tryOnly).toBe(true);
	} finally {
		admit.mockRestore();
	}
});

test("admit --probe prints capacity without reserving, and excludes --try", async () => {
	const state = tempDir();
	const quotaFile = join(state, "provider-quota.json");
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("QUEST_PROVIDER_QUOTA_PATH", undefined);
	// No reviewer's CLI, so none runs.
	stubEnv("PATH", state);
	const reviews = { M: { seats: 1, models: [{ harness: "claude", model: "claude-fable-5-2", effort: "high" }] } };
	const models = join(state, "models.json");
	writeFileSync(models, JSON.stringify({ reviews }));
	stubEnv("QUEST_MODELS_FILE", models);
	const runProbe = async (...args: string[]) => {
		const output: string[] = [];
		const code = await main(args, {
			stdout: (line) => output.push(line),
			stderr: () => {},
		});
		return { code, json: described(hostProbeOutput, JSON.parse(output.join(""))) };
	};
	const plain = await runProbe("admit", "--probe");
	expect(plain.code).toBe(0);
	expect(plain.json).toMatchObject({
		os: expect.any(String),
		arch: expect.any(String),
		nix: expect.any(Boolean),
		ready: expect.any(Boolean),
		pending: expect.any(Number),
		cpu: { budget: expect.any(Number) },
		reviews: { ...REVIEWS, ...reviews },
	});
	expect(plain.json.quota).toBeUndefined();
	const missing = { state: "missing", error: expect.stringContaining("is not installed") };
	expect(plain.json.reviewers).toEqual({ claude: missing, codex: missing, agy: missing });
	// Agents guess this name for it.
	const status = await runProbe("gate", "status");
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
	const withQuota = await runProbe("admit", "--probe");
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
		["admit", "--rank", "-", "--probe"],
		["admit", "--rank", "-", "--try"],
		["admit", "--timeout", "1"],
		["gate", "status", "--try"],
		["gate", "status", "now"],
		["gate", "--try", "ls"],
	])
		expect(await main(args, { stdout: () => {}, stderr: () => {} })).toBe(2);
});
