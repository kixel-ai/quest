import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Refusal } from "@kixel-ai/quest-core/errors";
import { type AdmissionDependencies, admission, admit, probe, processAdmission } from "../src/ci/admission";
import { COMMAND_CPUS, gate, type Host, type Pressure, SETTLE_MS, samplePressure } from "../src/ci/gate";
import { PENDING_MS, REFRESH_MS } from "../src/ci/lease-ledger";
import { main } from "../src/main";
import { canceller } from "../src/sys/interrupt";
import { tempDir } from "./fixture";
import { bin, config, hold, ids, queue, quote, start, stateOf, testLedger } from "./gate-shared";

const GiB = 2 ** 30;
const signal = new AbortController().signal;

/** A real ledger on a 32-CPU, 64 GiB host whose clock, available memory, and CPU pressure the test controls. */
function host() {
	const state = { now: 10 * PENDING_MS, memory: Infinity, cpu: null as Pressure | null };
	const now = () => state.now;
	const notices: string[] = [];
	const capacity: Host = {
		cpuBudget: 32,
		idleFloor: true,
		memory: () => ({ total: 64 * GiB, available: state.memory }),
		pressure: () => state.cpu,
	};
	const deps = {
		host: capacity,
		ledger: testLedger(now),
		poll: 1,
		notice: (text) => notices.push(text),
	} satisfies AdmissionDependencies as AdmissionDependencies;
	/** Queue `count` commands, the first `running` of them admitted. */
	const gated = (count: number, running = 0) => {
		for (let i = 0; i < count; i++) (i < running ? hold : queue)(deps.ledger);
	};
	const commands = () => deps.ledger.leases().filter(({ kind }) => kind === "command");
	const agents = () => deps.ledger.leases().filter(({ kind }) => kind === "agent");
	/** Whether one more agent is admitted without waiting. */
	const atOnce = async () => (await admit(deps, signal, { tryOnly: true })) !== false;
	return { state, notices, deps, gated, commands, agents, atOnce };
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
	expect(await admit(deps, signal)).toStartWith("agent-");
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

test("commands that reserve every CPU pause admission until one ends", async () => {
	const { state, deps, gated, commands, notices, atOnce } = host();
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
		deps.ledger.release(commands()[0]!.id);
	};
	expect(await admit(deps, signal)).toStartWith("agent-");
	expect(notices).toEqual([
		"busy (queue)",
		"waiting for free CPUs or the gate queue to drain before starting an agent",
	]);
	expect(waits).toEqual([[start, start + 5000, "queue"]]);
});

test("pending agents reserve CPUs up to the host's budget, decaying over PENDING_MS", async () => {
	const { state, deps, gated, notices, atOnce } = host();
	// Plenty of memory (Infinity), 32 CPUs: a burst of 8 dispatches fills them all and stops the 9th.
	const burst = [];
	for (let i = 0; i < 9; i++) burst.push(await atOnce());
	expect(burst).toEqual([true, true, true, true, true, true, true, true, false]);
	expect(notices).toEqual(["busy (queue)"]);
	expect(probe(deps)).toMatchObject({ pending: 8, cpu: { backlog: true }, ready: false, reason: "queue" });

	// Once reservations decay past 1/8 of PENDING_MS, 8 * (7/8) * 4 = 28 < 32 CPUs remain held and a 9th fits.
	state.now += PENDING_MS / 8;
	expect(probe(deps)).toMatchObject({ pending: 8, cpu: { backlog: false }, ready: true, reason: null });
	expect(await atOnce()).toBe(true);

	// Running/queued commands combine with pending reservations against the budget.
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

test("a sustained queue blocks admission even with a quarter of the CPUs free", async () => {
	const { state, deps, gated, atOnce } = host();
	deps.host.cpuBudget = 256;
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

test("a backward clock step does not age a waiter", () => {
	const { state, deps, gated } = host();
	gated(6, 5);
	const taken = state.now;
	expect(probe(deps).cpu.backlog).toBe(false);
	state.now -= SETTLE_MS;
	expect(probe(deps).cpu.backlog).toBe(false);
	state.now = taken + SETTLE_MS;
	expect(probe(deps)).toMatchObject({ cpu: { backlog: true }, ready: false, reason: "queue" });
});

test("the probe adds up what each command reserves, once for those on an enclosing gate's reservation", () => {
	const { deps } = host();
	const outer = hold(deps.ledger, { cpus: 12 });
	const inner = queue(deps.ledger, { cpus: 14, parentId: outer });
	start(deps.ledger, inner, true);
	hold(deps.ledger, { cpus: 1 });
	queue(deps.ledger, { cpus: 16 });
	expect(probe(deps)).toMatchObject({
		cpu: { budget: 32, running: 2, runningCpu: 15, queued: 1, queuedCpu: 16, backlog: false },
		ready: true,
	});
	hold(deps.ledger, { cpus: 1 });
	expect(probe(deps)).toMatchObject({ cpu: { runningCpu: 16, backlog: true }, reason: "queue" });
});

test.each<Pressure>([
	{ avg10: 12, avg60: 24 },
	{ load1: 1.2, load5: 1.6 },
])("the gate still throttles queued commands during a dip to %o", async (cpu) => {
	const { state, deps, gated, commands, atOnce } = host();
	state.cpu = cpu;
	gated(2);
	const busy = { cpu: { backlog: false }, ready: false, reason: "load" };
	expect(probe(deps)).toMatchObject(busy);
	start(deps.ledger, commands()[0]!.id);
	state.now += SETTLE_MS - 1;
	expect(probe(deps)).toMatchObject(busy);
	expect(await atOnce()).toBe(false);
	// Ten seconds on, the spacing ends, but the other has waited long enough to hold agents itself.
	state.now++;
	expect(probe(deps)).toMatchObject({ ready: false, reason: "queue" });
});

test("one-shot probes and agent claims distinguish pinned stalls from saturation even while settling", async () => {
	const { state, deps, gated, atOnce } = host();
	gated(2);
	let ticks = 0;
	deps.host.cpuTicks = () => ({ idle: 177 * ticks, busy: 63 * ticks++ });
	expect(await samplePressure(deps.host)).toBeNull();
	expect(ticks).toBe(0);
	state.cpu = { avg10: 65, avg60: 69 };
	const read = async () => probe(deps, await samplePressure(deps.host));
	expect(await read()).toMatchObject({
		ready: true,
		reason: null,
		cpu: { pressure: { ...state.cpu, idlePercent: 73.75 } },
	});
	expect(await atOnce()).toBe(true);
	state.cpu = { avg10: 12, avg60: 20 };
	expect(await read()).toMatchObject({ ready: true, reason: null });
	deps.host.cpuTicks = () => ({ idle: 43 * ticks, busy: 1237 * ticks++ });
	expect(await read()).toMatchObject({ ready: false, reason: "load" });
	state.cpu = { avg10: 22, avg60: 20 };
	expect(await atOnce()).toBe(false);
	state.cpu = { avg10: 60, avg60: 60, idlePercent: 12 };
	deps.host.cpuBudget = 16;
	expect(probe(deps).reason).toBe("load");
});

test("a cooled host admits beside a lone command, which nothing sees wait", () => {
	const { state, deps } = host();
	state.cpu = { avg10: 5, avg60: 20 };
	const ready = { ready: true, reason: null };
	expect(probe(deps)).toMatchObject(ready);
	hold(deps.ledger);
	expect(probe(deps)).toMatchObject(ready);
});

test("dead waiters count toward neither backlog nor settling", () => {
	const { state, deps } = host();
	state.cpu = { avg10: 5, avg60: 20 };
	// Owners nothing can identify, which stopped refreshing.
	const dead = testLedger(() => state.now - 3 * REFRESH_MS, stateOf(deps.ledger), {
		owner: { host: "elsewhere", pid: 1 },
	});
	queue(dead);
	queue(dead);
	expect(probe(deps)).toMatchObject({ cpu: { queued: 0, backlog: false }, ready: true, reason: null });
	expect(ids(deps.ledger)).toEqual([]);
});

test("concurrent admissions never claim the same room", async () => {
	const { state, deps, gated, agents } = host();
	const burst = () => Promise.all(Array.from({ length: 5 }, () => admit(deps, signal, { tryOnly: true })));
	gated(6, 6);
	expect((await burst()).filter(Boolean)).toHaveLength(2);
	state.now += PENDING_MS;
	state.memory = (6 * 4 + 13) * GiB;
	// The CPUs would fit two, and memory three.
	expect((await burst()).filter(Boolean)).toHaveLength(2);
	for (const { cpus } of agents()) expect(cpus).toBe(COMMAND_CPUS);
	for (const { id } of deps.ledger.leases()) deps.ledger.release(id);
	state.memory = 13 * GiB;
	expect((await burst()).filter(Boolean)).toHaveLength(3);
});

test.each<Pressure>([
	{ avg10: 50.5, avg60: 30 },
	{ avg10: 15, avg60: 15 },
	{ load1: 2.91, load5: 1.8 },
	{ load1: 2.0, load5: 0.5 },
])("saturated CPUs pause admission with room left, and the probe reports %o", async (cpu) => {
	const { state, deps, notices, atOnce, gated, commands } = host();
	state.cpu = cpu;
	expect(probe(deps)).toMatchObject({ cpu: { pressure: cpu, backlog: false }, ready: false, reason: "load" });
	expect(await atOnce()).toBe(false);
	// Named before a full queue, which a saturated host drains slowly.
	gated(8);
	expect(probe(deps).reason).toBe("load");
	for (const { id } of commands()) deps.ledger.release(id);
	const waits: string[] = [];
	deps.waited = async (_start, _end, reason) => void waits.push(reason);
	const notice = deps.notice;
	deps.notice = (text) => {
		notice(text);
		state.cpu = null;
	};
	expect(await admit(deps, signal)).toStartWith("agent-");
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
	const { state, deps, gated, agents, notices, atOnce } = host();
	state.memory = 0;
	gated(8);
	deps.waited = async () => {
		throw new Error("unexpected wait");
	};
	expect(await atOnce()).toBe(false);
	expect(notices).toEqual(["busy (memory)"]);
	expect(agents()).toEqual([]);
});

test("an agent dated in the future by a clock stepped backward still expires", async () => {
	const { state, agents, atOnce } = host();
	state.memory = 4 * GiB;
	expect(await atOnce()).toBe(true);
	state.now -= 1000;
	expect(await atOnce()).toBe(false);
	state.now -= PENDING_MS;
	expect(await atOnce()).toBe(true);
	expect(agents()).toHaveLength(1);
});

test("cancelling a waiting call rejects it and claims nothing", async () => {
	const { state, deps, agents } = host();
	state.memory = 0;
	const stop = new AbortController();
	deps.notice = () => stop.abort(new Error("cancelled"));
	await expect(admit(deps, stop.signal)).rejects.toThrow();
	expect(agents()).toEqual([]);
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

test("agents wait for a nested command's raised reservation even on a host without an idle floor", async () => {
	const { state, deps, atOnce } = host();
	deps.host.idleFloor = false;
	state.memory = 12 * GiB;
	const parent = hold(deps.ledger);
	const child = queue(deps.ledger, { parentId: parent, predictedBytes: 12 * GiB });
	start(deps.ledger, child, true);
	deps.ledger.measure(parent, 3 * GiB);
	expect(probe(deps).memory.headroom).toBe(3 * GiB);
	expect(await atOnce()).toBe(false);
	deps.ledger.release(child);
	expect(probe(deps).memory.headroom).toBe(11 * GiB);
	expect(await atOnce()).toBe(true);
});

test("a probe reports the host's capacity without claiming any", async () => {
	const { state, deps, gated, commands, atOnce } = host();
	await atOnce();
	state.memory = 7 * GiB;
	gated(9, 8);
	// All 32 CPUs are already occupied, so the 9th (queued) command cannot start beside them and is not double-counted.
	const expected = {
		memory: { total: 64 * GiB, available: 7 * GiB, need: 4 * GiB, headroom: -29 * GiB },
		pending: 1,
		cpu: { budget: 32, running: 8, runningCpu: 32, queued: 1, queuedCpu: 4, backlog: true, pressure: null },
		ready: false,
		reason: "memory",
	};
	expect(probe(deps)).toEqual(expected as ReturnType<typeof probe>);
	state.memory = 40 * GiB;
	expect(probe(deps)).toMatchObject({ pending: 1, memory: { headroom: 4 * GiB }, ready: false, reason: "queue" });
	for (const { id } of commands()) deps.ledger.release(id);
	expect(probe(deps)).toMatchObject({ ready: true, reason: null });
});

test("queued commands past the CPU budget do not create false memory deficits, while admissible and priority waiters still count", () => {
	const { state, deps } = host();
	deps.host = { ...deps.host, cpuBudget: 32, memory: () => ({ total: 128 * GiB, available: 80 * GiB }) };
	// 6 running (24 CPUs, 24 GiB residual) leave 8 free CPUs.
	for (let i = 0; i < 6; i++) hold(deps.ledger, { cpus: 4, predictedBytes: 4 * GiB });
	// First queued (4 CPUs, 10 GiB) fits in the 8 free CPUs; second (8 CPUs, 30 GiB) does not, blocking the FIFO tail;
	// a priority waiter (12 GiB) bypasses the CPU budget and still reserves memory.
	queue(deps.ledger, { cpus: 4, predictedBytes: 10 * GiB });
	queue(deps.ledger, { cpus: 8, predictedBytes: 30 * GiB });
	for (let i = 0; i < 10; i++) queue(deps.ledger, { cpus: 4, predictedBytes: 20 * GiB });
	queue(deps.ledger, { cpus: 4, predictedBytes: 12 * GiB, priority: true });
	state.memory = 80 * GiB;
	// Committed = 24 (running) + 10 (first FIFO waiter) + 12 (priority waiter) = 46 GiB -> 34 GiB headroom, reason=queue.
	expect(probe(deps)).toMatchObject({
		memory: { headroom: 34 * GiB },
		cpu: { running: 6, queued: 13, backlog: true },
		ready: false,
		reason: "queue",
	});
});

test("admissibleQueued subtracts priority CPUs, counts light backfills behind a CPU-blocked head, and caps queued memory at headroom", () => {
	// 1. Priority waiter consumes CPUs from remaining free CPUs ahead of normal waiters.
	{
		const { deps } = host();
		deps.host = { ...deps.host, cpuBudget: 32, memory: () => ({ total: 128 * GiB, available: 80 * GiB }) };
		for (let i = 0; i < 6; i++) hold(deps.ledger, { cpus: 4, predictedBytes: 4 * GiB }); // 24 CPUs, 24 GiB -> 8 free CPUs, 56 GiB left
		queue(deps.ledger, { cpus: 4, predictedBytes: 12 * GiB, priority: true }); // consumes 4 free CPUs -> 4 left
		queue(deps.ledger, { cpus: 4, predictedBytes: 10 * GiB }); // fits in remaining 4 CPUs -> 0 left
		queue(deps.ledger, { cpus: 4, predictedBytes: 10 * GiB }); // blocked on CPUs -> not counted
		// Committed = 24 + 12 + 10 = 46 GiB -> 34 GiB headroom (not 24 GiB).
		expect(probe(deps).memory.headroom).toBe(34 * GiB);
	}

	// 2. Up to backfillLimit(cpuBudget) light tasks behind a CPU-blocked heavy head count (less those already backfilled).
	{
		const { deps } = host();
		deps.host = { ...deps.host, cpuBudget: 32, memory: () => ({ total: 128 * GiB, available: 50 * GiB }) }; // backfillLimit(32) = 4
		for (let i = 0; i < 5; i++) hold(deps.ledger, { cpus: 4, predictedBytes: 4 * GiB }); // 20 CPUs, 20 GiB
		// 1 running backfilled light task -> 21 CPUs, 21 GiB running; 11 free CPUs, 29 GiB left, 3 backfill slots left.
		deps.ledger.enqueue(
			{ unit: null, priority: false, light: true, cpus: 1, predictedBytes: GiB, parentId: null },
			() => ({ backfilled: true, inheritsParent: false }),
		);
		queue(deps.ledger, { cpus: 16, predictedBytes: 20 * GiB }); // CPU-blocked head (16 > 11)
		for (let i = 0; i < 5; i++) queue(deps.ledger, { cpus: 1, predictedBytes: GiB, light: true });
		// Only 3 queued lights fit the remaining backfill slots (3 GiB), leaving 29 - 3 = 26 GiB headroom.
		expect(probe(deps)).toMatchObject({
			memory: { headroom: 26 * GiB },
			ready: false,
			reason: "queue",
		});
	}

	// 3. Queued memory is capped at remaining headroom so memory-blocked waiters do not stack false deficits.
	{
		const { deps } = host();
		deps.host = { ...deps.host, cpuBudget: 32, memory: () => ({ total: 128 * GiB, available: 30 * GiB }) };
		for (let i = 0; i < 4; i++) queue(deps.ledger, { cpus: 4, predictedBytes: 20 * GiB });
		expect(probe(deps)).toMatchObject({
			memory: { headroom: 0 },
			ready: false,
			reason: "memory",
		});
	}

	// 4. A memory-blocked priority waiter consumes remaining headroom and blocks light backfills behind it.
	{
		const { deps } = host();
		deps.host = { ...deps.host, cpuBudget: 32, memory: () => ({ total: 128 * GiB, available: 10 * GiB }) };
		queue(deps.ledger, { cpus: 4, predictedBytes: 20 * GiB, priority: true });
		queue(deps.ledger, { cpus: 1, predictedBytes: GiB, light: true });
		expect(probe(deps)).toMatchObject({
			memory: { headroom: 0 },
			ready: false,
			reason: "memory",
		});
	}

	// 5. Once the head would fit without already-running backfills, further queued lights are not charged (matches schedule()).
	{
		const { deps } = host();
		// 16 CPUs: 12 steady (12 GiB) + 1 running backfill (1 CPU, 1 GiB) = 13 CPUs, 13 GiB residual; available = 17 GiB -> 4 GiB left.
		// 4-CPU, 4-GiB head fits without the backfill (16 - 12 = 4 CPUs; 17 + 1 - 12 = 6 >= 4 GiB), so queued light cannot backfill.
		deps.host = { ...deps.host, cpuBudget: 16, memory: () => ({ total: 64 * GiB, available: 17 * GiB }) };
		hold(deps.ledger, { cpus: 12, predictedBytes: 12 * GiB });
		deps.ledger.enqueue(
			{ unit: null, priority: false, light: true, cpus: 1, predictedBytes: GiB, parentId: null },
			() => ({ backfilled: true, inheritsParent: false }),
		);
		queue(deps.ledger, { cpus: 4, predictedBytes: 4 * GiB });
		queue(deps.ledger, { cpus: 1, predictedBytes: GiB, light: true });
		expect(probe(deps)).toMatchObject({
			memory: { headroom: 4 * GiB },
			ready: false,
			reason: "queue",
		});
	}
});

test("first agent admission after a gate crashes preserves its reaping scope's recorded RSS", async () => {
	const gonePid = spawnSync(process.execPath, ["-e", ""]).pid!;
	const state = tempDir();
	const unit = join(state, "crashed.scope");
	const now = 10 * PENDING_MS;
	const dead = testLedger(() => now, state, { owner: { host: "local", pid: gonePid, start: "1" } });
	const crashedId = hold(dead, { cpus: 4, predictedBytes: 20 * GiB, unit });
	dead.measure(crashedId, 18 * GiB);
	// Keep `stop` stuck so the lease stays in `reaping` while admission evaluates it.
	const ledger = testLedger(() => now, state, {
		stop: () => {
			throw new Error("still stopping");
		},
	});
	const deps: AdmissionDependencies = {
		host: {
			cpuBudget: 32,
			idleFloor: true,
			memory: () => ({ total: 64 * GiB, available: 22 * GiB }),
			pressure: () => null,
		},
		ledger,
		notice() {},
	};
	// Residual is 20 - 18 = 2 GiB (not 20 GiB), so 22 - 2 = 20 GiB >= 4 GiB need and admission succeeds.
	expect(await admit(deps, signal, { tryOnly: true })).toStartWith("agent-");
});

test("a busy probe only reads, even while another process writes to a ledger with a table it does not know", async () => {
	const { state, deps, atOnce } = host();
	expect(await atOnce()).toBe(true);
	const other = new Database(deps.ledger.path);
	try {
		// 2e337d32a recorded busy episodes here.
		other.run("CREATE TABLE agent_busy (id INTEGER PRIMARY KEY, boot TEXT, since_ms INTEGER NOT NULL)");
		other.run("INSERT INTO agent_busy VALUES (1, 'boot', 1)");
		const dump = () => [other.query("SELECT * FROM agent_busy").all(), other.query("SELECT * FROM leases").all()];
		const before = dump();
		state.cpu = { avg10: 16, avg60: 15 };
		// A probe that needed the write lock would fail here.
		other.run("BEGIN IMMEDIATE");
		const probed = probe(deps);
		other.run("ROLLBACK");
		expect(probed).toMatchObject({ pending: 1, ready: false, reason: "load" });
		expect(probed).not.toHaveProperty("busyForMs");
		expect(dump()).toEqual(before);
		state.cpu = null;
		expect(await atOnce()).toBe(true);
	} finally {
		other.close();
	}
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

test("a refused oversized gate never enqueues a lease, blocks queued commands, or flips probe to busy", async () => {
	const { state, deps, commands } = host();
	state.memory = 40 * GiB;
	const stateDir = stateOf(deps.ledger);
	const runningId = hold(deps.ledger, { cpus: 4, predictedBytes: 4 * GiB });
	const before = probe(deps);
	expect(before).toMatchObject({
		ready: true,
		reason: null,
		memory: { total: 64 * GiB, headroom: 36 * GiB },
		cpu: { running: 1, queued: 0 },
	});

	await expect(
		gate([process.execPath, "-e", "0"], {
			host: deps.host,
			memory: 100 * GiB,
			run: {
				cwd: process.cwd(),
				env: { ...process.env, XDG_STATE_HOME: stateDir, QUEST_GATE_LEASE: undefined },
				cancel: canceller(),
				output: () => {},
				say: () => {},
				admitted: () => ({}),
				tree: () => null,
			},
		}),
	).rejects.toBeInstanceOf(Refusal);

	expect(commands().map(({ id }) => id)).toEqual([runningId]);
	expect(probe(deps)).toEqual(before);

	// A fitting command still runs cleanly beside the existing one.
	const fitting = await gate([process.execPath, "-e", "0"], {
		host: deps.host,
		memory: 8 * GiB,
		run: {
			cwd: process.cwd(),
			env: { ...process.env, XDG_STATE_HOME: stateDir, QUEST_GATE_LEASE: undefined },
			cancel: canceller(),
			output: () => {},
			say: () => {},
			admitted: () => ({}),
			tree: () => null,
		},
	});
	expect(fitting).toBe(0);
	expect(probe(deps)).toEqual(before);
});

// Stop the real CLI at a notice or inside claimAgent. The shell closes the selected reader or
// exits, then its caller resumes the CLI. No scheduler race between the disconnect and delivery.
const posix = test.skipIf(process.platform === "win32");

async function dispatch(
	when: "waiting" | "claimed" | "live",
	lost: "parent" | "stdout" | "stderr" | "notice" | "none" | "readonly",
	args: string,
) {
	const dir = tempDir();
	const ledger = testLedger(undefined, dir);
	const blocker = when === "claimed" ? null : hold(ledger);
	const preload = join(dir, "setup.ts");
	const module = join(dirname(bin), "ci/admission.ts");
	writeFileSync(
		preload,
		`
		import { admission, admit } from ${quote(module)};
		import { readFileSync, writeSync } from "node:fs";
		const pause = () => {
			writeSync(6, "ready\\n");
			readFileSync("resume");
		};
		admission.admit = (deps, signal, options) => {
			const blocker = ${JSON.stringify(blocker)};
			let sampled = false;
			deps.host = { cpuBudget: 4, idleFloor: true, pressure: () => {
					if (${when === "waiting"} && sampled) throw Error("caller survived until another sample");
					sampled = true;
					return null;
				},
				memory: () => ({ total: 16 * 2**30, available: 16 * 2**30 }) };
			const notice = deps.notice;
			deps.notice = text => {
				if (${lost === "notice"}) pause();
				notice(text);
				if (${when === "waiting"}) pause();
				if (blocker) deps.ledger.release(blocker);
			};
			if (${when === "live"}) deps.poll = 1;
			const claim = deps.ledger.claimAgent.bind(deps.ledger);
			deps.ledger.claimAgent = (...args) => {
				const result = claim(...args);
				if ("id" in result && ${when === "claimed" && lost !== "readonly"}) pause();
				return result;
			};
			return admit(deps, signal, options);
		};
		process.on("exit", code => writeSync(3, String(code) + "\\n"));
	`,
	);
	const cmd = `${[process.execPath, config, "--preload", preload, bin, "admit"].map(quote).join(" ")} ${args}`;
	const stdout = lost === "stdout" || lost === "notice" ? "peer" : "out";
	const stderr = lost === "stderr" || lost === "notice" ? "errpipe" : "err";
	// Open the ready writer in the shell before exec. If startup fails, the reader sees EOF,
	// and status goes through the already-open fd 3 even if the launching shell has exited.
	const pause = lost !== "none" && lost !== "readonly";
	const output = lost === "readonly" ? "1</dev/null" : `>${stdout}`;
	const launch = `${cmd} 3>&1 </dev/null ${output} 2>${stderr} ${pause ? "6>ready" : ""} &`;
	const script =
		lost === "parent"
			? `( ${launch} read -r msg <ready )`
			: `
		${launch}
		${stdout === "peer" ? "exec 4<peer" : ""}
		${stderr === "errpipe" ? "exec 5<errpipe" : ""}
		${pause ? "read -r msg <ready" : ""}
		${lost === "stdout" ? "exec 4<&-" : ""}
		${stderr === "errpipe" ? "exec 5<&-" : ""}
	`;
	const run = await promisify(execFile)(
		"/bin/sh",
		[
			"-ec",
			`
		mkfifo peer errpipe ready resume
		${script}
		${pause ? "echo go >resume" : ""}
		wait
	`,
		],
		{ cwd: dir, env: { ...process.env, XDG_STATE_HOME: dir }, encoding: "utf8" },
	);
	expect(run.stderr).toBe("");
	expect(run.stdout).toMatch(/^\d+\n$/);
	if (lost === "readonly") expect(readFileSync(join(dir, "err"), "utf8")).toContain("EBADF");
	const leases = ledger
		.leases()
		.filter((l) => l.kind === "agent")
		.map((l) => l.id);
	return {
		status: Number(run.stdout),
		leases,
		output: stdout === "out" && lost !== "readonly" ? readFileSync(join(dir, "out"), "utf8") : "",
	};
}

for (const lost of ["parent", "stdout", "stderr"] as const) {
	posix(`a waiting admit cancels on loss of ${lost} before the next capacity sample`, async () => {
		expect(await dispatch("waiting", lost, "--print-lease")).toEqual({ status: 143, leases: [], output: "" });
	});
}
for (const args of ["", "--print-lease", "--try --print-lease"]) {
	for (const lost of ["parent", "stdout"] as const) {
		posix(`admit${args ? ` ${args}` : ""} returns the claim on loss of ${lost} during claimAgent`, async () => {
			expect(await dispatch("claimed", lost, args)).toEqual({ status: 143, leases: [], output: "" });
		});
	}
}

posix("admit ignores stdin EOF with file output, and a broken notice pipe with live stdout", async () => {
	const file = await dispatch("live", "none", "--print-lease");
	expect(file.status).toBe(0);
	expect(file.leases).toEqual([file.output.trim()]);
	const pipe = await dispatch("live", "notice", "--print-lease");
	expect(pipe.status).toBe(0);
	expect(pipe.leases).toHaveLength(1);
});

test("only the nearest Tailscale SSH child moving to init disconnects an admission", async () => {
	const { sshDisconnected } = await import("../src/sys/admit-caller");
	const shell = { pid: 11, command: ["bash", "-c", "tailscaled be-child ssh"] };
	const daemon = { pid: 10, command: ["tailscaled"] };
	const outer = { pid: 9, command: ["tailscaled", "be-child", "ssh"] };
	for (const binary of ["/usr/bin/tailscaled", "/nix/store/example/bin/.tailscaled-wrapped"]) {
		const child = { pid: 12, command: [binary, "be-child", "ssh", "--has-tty=false"] };
		for (const chain of [[child], [shell, child, outer]]) {
			let parent = 42;
			const disconnected = sshDisconnected(chain, (pid) => (pid === child.pid ? parent : 1));
			expect(disconnected()).toBe(false);
			parent = 1;
			expect(disconnected()).toBe(true);
			parent = 0;
			expect(disconnected()).toBe(true);
			expect(
				sshDisconnected(
					chain,
					() => 1,
					() => true,
				)(),
			).toBe(false);
		}
	}
	let parent = 42;
	const local = sshDisconnected([shell, daemon], () => parent);
	parent = 1;
	expect(local()).toBe(false);
});

test("a failed lease write cancels and removes the actual claim", async () => {
	const { deps, agents } = host();
	const claim = spyOn(admission, "admit").mockImplementation(async (actual, signal, options) => {
		actual.ledger = deps.ledger;
		actual.host = deps.host;
		return admit(actual, signal, options);
	});
	try {
		let writes = 0;
		const stdout = () => {
			writes++;
			throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
		};
		expect(await main(["admit", "--try", "--print-lease"], { stdout, stderr() {} })).toBe(143);
		expect(writes).toBe(1);
		expect(agents()).toEqual([]);
	} finally {
		claim.mockRestore();
	}
});

test("an OpenSSH shell can outlive the non-PTY session holding its output", async () => {
	const { sshDisconnected } = await import("../src/sys/admit-caller");
	for (const command of [["sshd-session: user@notty", "", ""], ["sshd-session:", "user@notty"], ["sshd: user@notty"]]) {
		let connected = true;
		const disconnected = sshDisconnected(
			[
				{ pid: 17, command: ["sh", "-c", "lease=$(quest admit --print-lease)"] },
				{ pid: 16, command },
			],
			undefined,
			(pid) => pid !== 16 || connected,
		);
		expect(disconnected()).toBe(false);
		connected = false;
		expect(disconnected()).toBe(true);
	}
});

posix("a lease write to a read-only descriptor reports the error and releases the row", async () => {
	expect(await dispatch("claimed", "readonly", "--try --print-lease")).toEqual({ status: 143, leases: [], output: "" });
});
