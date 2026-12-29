import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AdmissionDependencies, admit, PENDING_MS, probe, processAdmission } from "../src/ci/admission";
import { type Host, Line, type Pressure, SETTLE_MS } from "../src/ci/gate";
import { currentOwner } from "../src/sys/supervise";
import { tempDir } from "./fixture";

const GiB = 2 ** 30;
const signal = new AbortController().signal;

/** Real lines on a 16-CPU, 64 GiB host whose clock, available memory, and CPU pressure the test controls. */
function host() {
	const state = { now: 10 * PENDING_MS, memory: Infinity, cpu: null as Pressure | null };
	const env = { XDG_STATE_HOME: tempDir() };
	const now = () => state.now;
	const notices: string[] = [];
	const capacity: Host = {
		slots: 8,
		idleFloor: true,
		memory: () => ({ total: 64 * GiB, available: state.memory }),
		pressure: () => state.cpu,
	};
	const deps = {
		host: capacity,
		commands: new Line("commands", { env, now }),
		agents: new Line("agents", { env, now, lifetime: PENDING_MS }),
		poll: 1,
		notice: (text) => notices.push(text),
	} satisfies AdmissionDependencies as AdmissionDependencies;
	/** Queue `count` commands, the first `running` of them admitted. */
	const gated = (count: number, running = 0) => {
		for (let i = 0; i < count; i++) {
			const ticket = deps.commands.take();
			if (i < running) deps.commands.admit(ticket);
		}
	};
	/** Whether one more agent is admitted without waiting. */
	const atOnce = () => admit(deps, signal, { tryOnly: true });
	return { state, notices, deps, gated, atOnce };
}

test("a fan-out fills the host's memory, and each agent frees its share once it would have built", async () => {
	const { state, deps, notices, atOnce } = host();
	state.memory = 15 * GiB;
	// 15 GiB less 0, 1, and 2 agents not yet building still leaves one command's 4 GiB; a fourth would not.
	expect([await atOnce(), await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, true, false]);
	// The fourth waits, and starts once the first three no longer count.
	const notice = deps.notice;
	deps.notice = (text) => {
		notice(text);
		state.now += PENDING_MS + 3;
	};
	expect(await admit(deps, signal)).toBe(true);
	// Each waiting call names what it waits for once, however long it waits.
	expect(notices).toEqual(["busy (memory)", "waiting for free memory before starting an agent"]);
	expect(probe(deps).pending).toBe(1);
});

test("an agent's reservation shrinks linearly to nothing, whichever way the clock moves", async () => {
	const { state, deps, atOnce } = host();
	state.memory = 7 * GiB;
	const admitted = state.now;
	expect(await atOnce()).toBe(true);
	// 7 GiB leaves the 4 GiB one agent needs once at most 3 of the first one's 4 are still reserved, a quarter in.
	for (const [age, headroom, ready] of [
		[0, 3, false],
		[PENDING_MS / 4 - 1000, undefined, false],
		[PENDING_MS / 4, 4, true],
		[PENDING_MS / 2, 5, true],
		[-PENDING_MS / 2, 5, true],
		[(PENDING_MS * 3) / 4, 6, true],
	] as const) {
		state.now = admitted + age;
		const probed = probe(deps);
		expect(probed).toMatchObject({ pending: 1, ready });
		expect(Number.isInteger(probed.memory.headroom)).toBe(true);
		if (headroom !== undefined) expect(probed.memory.headroom).toBe(headroom * GiB);
	}
	// Reservations of different ages add up: a quarter of the first, all of the second.
	expect(await atOnce()).toBe(true);
	expect(probe(deps)).toMatchObject({ pending: 2, memory: { headroom: 2 * GiB }, ready: false });
	state.now = admitted + PENDING_MS;
	expect(probe(deps)).toMatchObject({ pending: 1, memory: { headroom: 4 * GiB }, ready: true });
});

test("where the host has no idle floor, as on macOS, the first agent starts whatever memory reads", async () => {
	const { state, deps, atOnce } = host();
	state.memory = 0;
	expect(await atOnce()).toBe(false);
	deps.host = { ...deps.host, idleFloor: false };
	// With none pending, one starts, and the next waits.
	expect([await atOnce(), await atOnce()]).toEqual([true, false]);
});

test("a memory stall holds agents, and the probe names memory", async () => {
	const { deps, atOnce } = host();
	deps.host = { ...deps.host, memoryPressure: () => ({ avg10: 25, avg60: 0 }) };
	expect(probe(deps)).toMatchObject({ ready: false, reason: "memory" });
	expect(await atOnce()).toBe(false);
	deps.host.memoryPressure = () => null;
	expect(await atOnce()).toBe(true);
});

test("a full set of gate slots pauses admission until one frees", async () => {
	const { state, deps, gated, notices, atOnce } = host();
	gated(6, 6);
	expect(await atOnce()).toBe(true);
	gated(1);
	expect(await atOnce()).toBe(false);
	const waits: [number, number, string][] = [];
	deps.waited = async (start, end, reason) => void waits.push([start, end, reason]);
	const start = state.now;
	const notice = deps.notice;
	deps.notice = (text) => {
		notice(text);
		state.now += 5000;
		deps.commands.release(deps.commands.tickets()[0]!.number);
	};
	expect(await admit(deps, signal)).toBe(true);
	expect(notices).toEqual([
		"busy (queue)",
		"waiting for a free gate slot or the gate queue to drain before starting an agent",
	]);
	expect(waits).toEqual([[start, start + 5000, "queue"]]);
});

test("pending agents reserve CPU slots up to the host's slot budget, decaying over PENDING_MS", async () => {
	const { state, deps, gated, notices, atOnce } = host();
	// Plenty of memory (Infinity), 8 slots (32 CPUs): a burst of 8 dispatches fills all slots and stops the 9th.
	const burst = [];
	for (let i = 0; i < 9; i++) burst.push(await atOnce());
	expect(burst).toEqual([true, true, true, true, true, true, true, true, false]);
	expect(notices).toEqual(["busy (queue)"]);
	expect(probe(deps)).toMatchObject({ pending: 8, cpu: { backlog: true }, ready: false, reason: "queue" });

	// Once reservations decay past 1/8 of PENDING_MS, 8 * (7/8) * 4 = 28 < 32 CPUs remain held and a 9th fits.
	state.now += PENDING_MS / 8;
	expect(probe(deps)).toMatchObject({ pending: 8, cpu: { backlog: false }, ready: true, reason: null });
	expect(await atOnce()).toBe(true);

	// Running/queued commands combine with pending reservations against host.slots.
	state.now += PENDING_MS;
	gated(6, 5);
	expect([await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, false]);
	expect(probe(deps)).toMatchObject({
		pending: 2,
		cpu: { running: 5, queued: 1, backlog: true },
		ready: false,
		reason: "queue",
	});
});

test("a sustained queue blocks admission even with 16 of 64 slots free", async () => {
	const { state, deps, gated, atOnce } = host();
	deps.host.slots = 64;
	gated(29, 29);
	state.now += SETTLE_MS;
	gated(19);
	state.now += SETTLE_MS - 1;
	expect(probe(deps)).toMatchObject({
		cpu: { budget: 256, running: 29, runningCpu: 116, queued: 19, queuedCpu: 76, backlog: false },
		ready: true,
		reason: null,
	});
	state.now++;
	expect(probe(deps)).toMatchObject({ cpu: { backlog: true }, ready: false, reason: "queue" });
	expect(await atOnce()).toBe(false);
});

test("same-millisecond tickets and a backward clock step do not age a waiter", () => {
	const { state, deps, gated } = host();
	gated(6, 5);
	const waiter = deps.commands.tickets().at(-1)!;
	expect(waiter.number).toBeGreaterThan(state.now);
	expect(probe(deps).cpu.backlog).toBe(false);
	state.now -= SETTLE_MS;
	expect(probe(deps).cpu.backlog).toBe(false);
	state.now = waiter.number + SETTLE_MS;
	expect(probe(deps)).toMatchObject({ cpu: { backlog: true }, ready: false, reason: "queue" });
});

test.each<Pressure>([
	{ avg10: 12, avg60: 24 },
	{ load1: 1.2, load5: 1.6 },
])("the gate still throttles queued commands during a dip to %o", async (cpu) => {
	const { state, deps, gated, atOnce } = host();
	state.cpu = cpu;
	gated(2);
	const busy = { cpu: { backlog: false }, ready: false, reason: "load" };
	expect(probe(deps)).toMatchObject(busy);
	deps.commands.admit(deps.commands.tickets()[0]!.number);
	state.now += SETTLE_MS - 1;
	expect(probe(deps)).toMatchObject(busy);
	expect(await atOnce()).toBe(false);
	// The second ticket is one millisecond younger than the running command.
	state.now++;
	expect(probe(deps)).toMatchObject({ ready: true, reason: null });
});

test("a cooled host admits through a lone command's take and admit", () => {
	const { state, deps } = host();
	state.cpu = { avg10: 5, avg60: 20 };
	const ready = { ready: true, reason: null };
	expect(probe(deps)).toMatchObject(ready);
	const own = deps.commands.take();
	expect(probe(deps)).toMatchObject(ready);
	deps.commands.admit(own);
	expect(probe(deps)).toMatchObject(ready);
});

test("dead and incomplete stale waiters count toward neither backlog nor settling", () => {
	const { state, deps } = host();
	state.cpu = { avg10: 5, avg60: 20 };
	const { directory } = deps.commands;
	const { pid } = spawnSync(process.execPath, ["-e", ""]);
	writeFileSync(join(directory, "1"), JSON.stringify({ owner: { ...currentOwner(), pid } }));
	const partial = join(directory, "2");
	writeFileSync(partial, "{");
	const stale = new Date(state.now - SETTLE_MS);
	utimesSync(partial, stale, stale);
	expect(probe(deps)).toMatchObject({ cpu: { queued: 0, backlog: false }, ready: true, reason: null });
	expect(readdirSync(directory)).toEqual([]);
});

test("concurrent admission rechecks CPU slot capacity behind an earlier ticket", async () => {
	const { deps, gated, atOnce } = host();
	gated(7, 7);
	const { take } = deps.agents;
	deps.agents.take = function () {
		take.call(this);
		return take.call(this);
	};
	expect(await atOnce()).toBe(false);
	expect(deps.agents.tickets()).toHaveLength(1);
});

test.each<Pressure>([
	{ avg10: 50.5, avg60: 30 },
	{ avg10: 15, avg60: 15 },
	{ load1: 2.91, load5: 1.8 },
	{ load1: 2.0, load5: 0.5 },
])("saturated CPUs pause admission with slots free, and the probe reports %o", async (cpu) => {
	const { state, deps, notices, atOnce, gated } = host();
	state.cpu = cpu;
	expect(probe(deps)).toMatchObject({ cpu: { pressure: cpu, backlog: false }, ready: false, reason: "load" });
	expect(await atOnce()).toBe(false);
	// Named before a full line, which a saturated host drains slowly.
	gated(8);
	expect(probe(deps).reason).toBe("load");
	for (const { number } of deps.commands.tickets()) deps.commands.release(number);
	const waits: string[] = [];
	deps.waited = async (_start, _end, reason) => void waits.push(reason);
	const notice = deps.notice;
	deps.notice = (text) => {
		notice(text);
		state.cpu = null;
	};
	expect(await admit(deps, signal)).toBe(true);
	expect(notices).toEqual(["busy (load)", "waiting for CPU pressure to ease before starting an agent"]);
	expect(waits).toEqual(["load"]);
});

test("a transient Linux PSI spike still admits an agent with or without a fresh waiter", async () => {
	const { state, deps, gated, atOnce } = host();
	state.cpu = { avg10: 55, avg60: 8.5 };
	expect(probe(deps)).toMatchObject({ cpu: { pressure: state.cpu, backlog: false }, ready: true, reason: null });
	gated(2, 1);
	state.now += SETTLE_MS - 1;
	expect(probe(deps)).toMatchObject({ cpu: { queued: 1, backlog: false }, ready: true, reason: null });
	expect(await atOnce()).toBe(true);
});

test("try admission refuses without logging a wait or claiming room, naming memory first", async () => {
	const { state, deps, gated, notices, atOnce } = host();
	state.memory = 0;
	gated(8);
	deps.waited = async () => {
		throw new Error("unexpected wait");
	};
	expect(await atOnce()).toBe(false);
	expect(notices).toEqual(["busy (memory)"]);
	expect(deps.agents.tickets()).toEqual([]);
});

test.each([1, 2])("admission rechecks %i agents' room behind a concurrent claim", async (agents) => {
	const { state, deps, atOnce } = host();
	state.memory = agents * 4 * GiB;
	const { take } = deps.agents;
	deps.agents.take = function () {
		take.call(this);
		return take.call(this);
	};
	expect(await atOnce()).toBe(agents === 2);
	expect(deps.agents.tickets()).toHaveLength(agents);
});

test("an agent dated in the future by a clock stepped backward still expires", async () => {
	const { state, deps, atOnce } = host();
	state.memory = 4 * GiB;
	expect(await atOnce()).toBe(true);
	state.now -= 1000;
	expect(await atOnce()).toBe(false);
	state.now -= PENDING_MS;
	expect(await atOnce()).toBe(true);
	expect(deps.agents.tickets()).toHaveLength(1);
});

test("cancelling a waiting call rejects it and claims nothing", async () => {
	const { state, deps } = host();
	state.memory = 0;
	const stop = new AbortController();
	deps.notice = () => stop.abort(new Error("cancelled"));
	await expect(admit(deps, stop.signal)).rejects.toThrow();
	expect(deps.agents.tickets()).toEqual([]);
});

test.each([true, false])("pre-launch waits respect hostMetrics=%s", async (enabled) => {
	const root = tempDir();
	const config = join(root, "quest");
	mkdirSync(config);
	writeFileSync(join(config, "config.json"), JSON.stringify({ telemetry: { hostMetrics: enabled } }));
	const { state, deps } = host();
	deps.waited = processAdmission({ XDG_CONFIG_HOME: root, XDG_STATE_HOME: root }, () => {}).waited;
	const log = join(config, "host-runs");
	await admit(deps, signal);
	expect(existsSync(log)).toBe(false);
	const start = state.now;
	state.memory = 0;
	deps.notice = () => {
		state.now += 5000;
		state.memory = Infinity;
	};
	await admit(deps, signal);
	if (!enabled) return expect(existsSync(log)).toBe(false);
	const [file] = readdirSync(log);
	expect(JSON.parse(readFileSync(join(log, file!), "utf8"))).toEqual({
		kind: "agent-admit",
		start: new Date(start).toISOString(),
		end: new Date(start + 5000).toISOString(),
		waitReason: "memory",
	});
});

test("a probe reports the host's capacity without claiming any", async () => {
	const { state, deps, gated, atOnce } = host();
	await atOnce();
	state.memory = 7 * GiB;
	gated(9, 8);
	const expected = {
		memory: { total: 64 * GiB, available: 7 * GiB, need: 4 * GiB, headroom: 3 * GiB },
		pending: 1,
		cpu: { budget: 32, running: 8, runningCpu: 32, queued: 1, queuedCpu: 4, backlog: true, pressure: null },
		ready: false,
		reason: "memory",
	};
	expect(probe(deps)).toEqual(expected as ReturnType<typeof probe>);
	state.memory = 8 * GiB;
	expect(probe(deps)).toMatchObject({ pending: 1, ready: false, reason: "queue" });
	for (const { number } of deps.commands.tickets()) deps.commands.release(number);
	expect(probe(deps)).toMatchObject({ ready: true, reason: null });
});

test("probe exposes fresh provider quota headroom while keeping ready compute-only", () => {
	const { deps } = host();
	deps.quota = () => ({});
	expect(probe(deps)).not.toHaveProperty("quota");

	const quota = {
		agy: {
			remainingPercent: 0,
			resetsAt: "2030-03-17T17:46:40.000Z",
			models: { "gemini-4-neon": { remainingPercent: 0, resetsAt: "2030-03-17T17:46:40.000Z" } },
			updatedAt: "2026-12-17T12:00:00.000Z",
		},
	};
	deps.quota = () => quota;
	expect(probe(deps)).toMatchObject({ ready: true, reason: null, quota });
});
