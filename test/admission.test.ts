import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AdmissionDependencies,
	AGENT_POLL_MS,
	admit,
	PENDING_MS,
	probe,
	processAdmission,
} from "../packages/cli/src/ci/admission";
import { type Admission, type Entry, entryHost, fileHost, type Host, room } from "../packages/cli/src/ci/gate";
import { tempDir } from "./fixture";

const GiB = 2 ** 30;
const signal = new AbortController().signal;
// A known start keeps simulated callers live without real gate heartbeats as the clock advances.
const me = { pid: 1, start: "live" };

/** Real ledgers, with available memory, a clock, and process liveness the test controls. */
function host() {
	const state = {
		now: 10 * PENDING_MS,
		memory: Infinity,
		dead: new Set<number>(),
	};
	const sleeps: number[] = [];
	const notices: string[] = [];
	const controlled = <T extends Entry>(file: Host<T>): Host<T> => ({
		...file,
		memory: () => state.memory,
		idleFloor: true,
		pressure: () => 0,
		cpuPressure: () => null,
		running: (entry) => entry.pid !== undefined && !state.dead.has(entry.pid),
		sleep: async (ms) => {
			sleeps.push(ms);
			state.now += ms;
		},
	});
	const gate = controlled(fileHost(tempDir(), () => state.now));
	const deps: AdmissionDependencies = {
		need: 4 * GiB,
		gate,
		limits: { cpu: 16, memory: 64 * GiB },
		agents: controlled(entryHost(tempDir(), () => state.now)),
		notice: (text) => notices.push(text),
	};
	const gated = (admissions: Admission[]) => gate.publish(gate.ledger(), admissions);
	/** Whether one more agent is admitted without waiting. */
	const atOnce = (held?: number) => {
		const agents = {
			...deps.agents,
			sleep: async () => {
				throw new Error("unexpected sleep");
			},
		};
		return admit({ ...deps, agents }, signal, { held, tryOnly: true });
	};
	return { state, sleeps, notices, deps, gated, atOnce };
}

test("sustained CPU pressure blocks agent placement, but a burst or a cooling host does not", async () => {
	const { deps, atOnce, notices } = host();
	const pressure = { avg10: 42.9, avg60: 16.5 };
	deps.gate.cpuPressure = () => pressure;
	expect(probe(deps)).toMatchObject({ cpu: { pressure, backlog: false }, ready: false, reason: "load" });
	expect(await atOnce()).toBe(false);
	expect(notices).toEqual(["busy (load)"]);
	pressure.avg60 = 5;
	expect(probe(deps).ready).toBe(true);
	pressure.avg10 = 0;
	pressure.avg60 = 42;
	expect(await atOnce()).toBe(true);
});

test("a fan-out fills the host's memory, and each agent frees its share once it would have built", async () => {
	const { state, deps, sleeps, notices, atOnce } = host();
	state.memory = 15 * GiB;
	// 15 GiB less 0, 1, and 2 agents not yet building still leaves one command's 4 GiB; a fourth would not.
	expect([await atOnce(), await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, true, false]);
	// The fourth waits, and starts once the first three no longer count.
	await admit(deps, signal);
	expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(PENDING_MS);
	expect(new Set(sleeps)).toEqual(new Set([AGENT_POLL_MS]));
	// Each waiting call names what it waits for once, however long it waits.
	expect(notices).toEqual(["busy (memory)", "waiting for free memory before starting an agent"]);
});

test("where the host has no idle floor, as on macOS, the first agent starts whatever memory reads", async () => {
	const { state, deps, atOnce } = host();
	state.memory = 0;
	expect(await atOnce()).toBe(false);
	deps.gate = { ...deps.gate, idleFloor: false };
	expect(probe(deps).ready).toBe(true);
	// With none pending, one starts, and the next waits.
	expect([await atOnce(), await atOnce()]).toEqual([true, false]);
});

test("each agent not yet building takes one command's memory", async () => {
	const { state, atOnce } = host();
	state.memory = 9 * GiB;
	expect([await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, false]);
});

test("agents start whatever the gate's admissions hold, while memory has room and its queue is short", async () => {
	const { state, gated, atOnce } = host();
	state.memory = 9 * GiB;
	// Commands filling the budgets, and a queue under two CPU budgets, hold back only gated work.
	gated([
		{ id: "build", at: state.now, ...me, cpu: 64, memory: 64 * GiB },
		{ id: "test", at: state.now, ...me, cpu: 64, memory: 64 * GiB },
		{ id: "queued", at: state.now, ...me, cpu: 32, memory: GiB, queued: "finish" },
	]);
	expect([await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, false]);
});

/** `count` queued callers charged `cpu` each. */
const queued = (count: number, cpu: number, pid = me.pid): Admission[] =>
	Array.from({ length: count }, (_, i) => ({
		id: `queued-${i}`,
		at: 0,
		pid,
		start: pid === me.pid ? me.start : "gone",
		cpu,
		memory: GiB,
		queued: "start" as const,
	}));

test.each(["memory", "queue"])(
	"try admission refuses %s without sleeping, logging a wait or publishing",
	async (reason) => {
		const { state, deps, gated, notices, atOnce } = host();
		if (reason === "memory") state.memory = 0;
		else gated([{ id: "run", at: state.now, ...me, cpu: 16, memory: GiB }, ...queued(20, 4)]);
		deps.waited = async () => {
			throw new Error("unexpected wait");
		};
		const before = deps.agents.ledger();
		expect(await atOnce()).toBe(false);
		expect(notices).toEqual([`busy (${reason})`]);
		expect(deps.agents.ledger()).toEqual(before);
	},
);

test.each([1, 2])("try admission rechecks %i available slots after a concurrent claim", async (slots) => {
	const { state, deps, atOnce } = host();
	state.memory = slots * deps.need;
	const { publish } = deps.agents;
	deps.agents.publish = (base, entries) => {
		if (base.version === 0) publish(base, [{ id: "other", at: state.now }]);
		return publish(base, entries);
	};
	expect(await atOnce()).toBe(slots === 2);
	const { admissions } = deps.agents.ledger();
	expect(admissions).toHaveLength(slots);
	expect(admissions[0]?.id).toBe("other");
});

test("a gate queue over two CPU budgets whose head has no room pauses admission until it drains", async () => {
	const { state, deps, gated, notices, sleeps, atOnce } = host();
	// Three commands of 5 CPUs leave no room for a fourth on a 16-CPU budget, though they do not fill it.
	const running = [0, 1, 2].map((i) => ({ id: `run-${i}`, at: state.now, ...me, cpu: 5, memory: GiB }));
	gated([...running, ...queued(7, 5)]);
	expect(await atOnce()).toBe(false);
	expect(notices).toEqual(["busy (queue)"]);
	// Once the queue is no more than two budgets, the waiting call starts.
	deps.agents.sleep = async (ms) => {
		sleeps.push(ms);
		state.now += ms;
		gated([...running, ...queued(6, 5)]);
	};
	const waits: [number, number, string][] = [];
	deps.waited = async (start, end, reason) => void waits.push([start, end, reason]);
	const start = state.now;
	await admit(deps, signal);
	expect(notices[1]).toBe("waiting for gate queue backlog to drain before starting an agent");
	expect(waits).toEqual([[start, start + AGENT_POLL_MS, "queue"]]);
});

test("a long queue whose head has room in the CPU budget, as one waiting only for memory, does not pause admission", async () => {
	const { gated, atOnce } = host();
	gated(queued(20, 4));
	expect(await atOnce()).toBe(true);
});

test("dead queued callers never count as backlog", async () => {
	const { state, gated, atOnce } = host();
	state.dead.add(4242);
	gated([{ id: "run", at: state.now, ...me, cpu: 16, memory: GiB }, ...queued(20, 4, 4242)]);
	expect(await atOnce()).toBe(true);
});

test("memory holds name memory, even beside a backlog", async () => {
	const { state, gated, notices, atOnce } = host();
	state.memory = 0;
	gated([{ id: "run", at: state.now, ...me, cpu: 16, memory: GiB }, ...queued(20, 4)]);
	expect(await atOnce()).toBe(false);
	expect(notices).toEqual(["busy (memory)"]);
});

test("an agent whose launcher exited no longer counts, and one still running counts only while it may yet build", async () => {
	const { state, atOnce } = host();
	state.memory = 4 * GiB;
	expect([await atOnce(4242), await atOnce()]).toEqual([true, false]);
	state.dead.add(4242);
	expect(await atOnce()).toBe(true);
	state.now += PENDING_MS;
	expect([await atOnce(4243), await atOnce()]).toEqual([true, false]);
	state.now += PENDING_MS;
	expect(await atOnce()).toBe(true);
});

test("an agent dated in the future by a clock stepped backward counts from now, and still expires", async () => {
	const { state, deps, sleeps } = host();
	state.memory = 4 * GiB;
	deps.agents.publish(deps.agents.ledger(), [{ id: "ahead", at: state.now + 12 * PENDING_MS }]);
	await admit(deps, signal);
	expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(PENDING_MS);
});

test.each([
	[true, "memory"],
	[true, "load"],
	[false, "load"],
] as const)("pre-launch waits respect hostMetrics=%s for %s", async (enabled, reason) => {
	const root = tempDir();
	const config = join(root, "quest");
	mkdirSync(config);
	writeFileSync(join(config, "config.json"), JSON.stringify({ telemetry: { hostMetrics: enabled } }));
	const { state, deps } = host();
	const env = { XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, QUEST_GATE_ADMITTED: "1" };
	deps.waited = processAdmission(env, () => {}).waited;
	const log = join(config, "host-runs");
	await admit(deps, signal);
	expect(existsSync(log)).toBe(false);
	const start = state.now;
	if (reason === "memory") deps.gate.memory = () => (state.now === start ? 0 : Infinity);
	else deps.gate.cpuPressure = () => (state.now === start ? { avg10: 16.5, avg60: 16.5 } : null);
	await admit(deps, signal);
	if (!enabled) {
		expect(existsSync(log)).toBe(false);
		return;
	}
	const [file] = readdirSync(log);
	expect(
		readFileSync(join(log, file!), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line)),
	).toEqual([
		{
			kind: "agent-admit",
			start: new Date(start).toISOString(),
			end: new Date(start + AGENT_POLL_MS).toISOString(),
			waitReason: reason,
		},
	]);
});

/**
 * A coordinator starting 60 agents as fast as admission allows, each queueing a 4-CPU, two-minute check every five
 * minutes of its half-hour life, against a 16-CPU gate that starts its queue in order, for two hours. Returns the
 * checks completed and the 95th-percentile queue wait, with backlog backpressure or, given an unbounded CPU budget,
 * memory-only admission.
 */
async function simulate(backpressure: boolean) {
	const { state, deps, gated, atOnce } = host();
	const limits = { cpu: 16, memory: 64 * GiB };
	if (!backpressure) deps.limits = { ...limits, cpu: Infinity };
	const end = state.now + 2 * 60 * 60_000;
	const agents: number[] = [];
	const queue: Admission[] = [];
	let running: (Admission & { ends: number })[] = [];
	const waits: number[] = [];
	let completed = 0;
	for (; state.now < end; state.now += AGENT_POLL_MS) {
		completed += running.filter((check) => check.ends <= state.now).length;
		running = running.filter((check) => check.ends > state.now);
		while (queue[0] !== undefined && room(limits, "queue", queue[0], running, [])) {
			const { queued: _, ...check } = queue.shift()!;
			waits.push(state.now - check.at);
			running.push({ ...check, at: state.now, ends: state.now + 2 * 60_000 });
		}
		for (const born of agents)
			if (born + 30 * 60_000 > state.now && (state.now - born) % (5 * 60_000) === 0)
				queue.push({ id: `${born}-${state.now}`, at: state.now, ...me, cpu: 4, memory: GiB, queued: "start" });
		gated([...running.map(({ ends: _, ...check }) => check), ...queue]);
		if (agents.length < 60 && (await atOnce())) agents.push(state.now + AGENT_POLL_MS);
	}
	waits.sort((a, b) => a - b);
	return { completed, tail: waits[Math.floor(waits.length * 0.95)]! };
}

test("in a mixed workload, backpressure completes as many checks with a shorter tail queue wait", async () => {
	const bounded = await simulate(true);
	const unbounded = await simulate(false);
	// Both keep the CPU budget full; only the queue's length differs. Agents already admitted still queue their later
	// checks, so the tail shrinks severalfold rather than vanishing.
	expect(bounded.completed).toBeGreaterThanOrEqual(unbounded.completed);
	expect(bounded.tail).toBeLessThan(unbounded.tail / 2);
});

test("a probe counts future reservations without repairing the clock or recording a wait", () => {
	const { state, deps, gated, notices, sleeps } = host();
	state.memory = 3 * GiB;
	deps.agents.publish(deps.agents.ledger(), [
		{ id: "future", at: state.now + 1 },
		{ id: "expired", at: state.now - PENDING_MS },
	]);
	state.dead.add(2);
	gated([
		{ id: "run", at: state.now, ...me, cpu: 16, memory: GiB },
		...queued(9, 4),
		...queued(1, 100, 2).map((entry) => ({ ...entry, id: "dead" })),
	]);
	const before = deps.agents.ledger();
	deps.waited = async () => {
		throw new Error("unexpected wait");
	};
	expect(probe(deps)).toEqual({
		memory: { total: 64 * GiB, available: 3 * GiB, need: 4 * GiB, headroom: -GiB },
		pending: 1,
		cpu: { budget: 16, running: 1, runningCpu: 16, queued: 9, queuedCpu: 36, backlog: true, pressure: null },
		ready: false,
		reason: "memory",
	});
	state.memory = 8 * GiB;
	expect(probe(deps)).toMatchObject({ ready: false, reason: "queue" });
	gated([]);
	expect(probe(deps)).toMatchObject({ ready: true, reason: null });
	expect(deps.agents.ledger()).toEqual(before);
	expect([...notices, ...sleeps]).toEqual([]);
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
