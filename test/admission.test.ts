import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
	AGENT_POLL_MS,
	type AdmissionDependencies,
	PENDING_MS,
	admit,
	processAdmission,
} from "../packages/cli/src/admission";
import { type Admission, type Host, fileHost, processStart } from "../packages/cli/src/gate";
import { tempDir } from "./fixture";

const GiB = 2 ** 30;
const signal = new AbortController().signal;
const me = { pid: process.pid, start: processStart(process.pid) };

/** A host of `usable` memory with real ledgers, and available memory, a clock, and process liveness the test controls. */
function host(usable = 64 * GiB) {
	const state = {
		now: 10 * PENDING_MS,
		memory: Infinity,
		dead: new Set<number>(),
		stop: Infinity,
	};
	const sleeps: number[] = [];
	const notices: string[] = [];
	const ledger = (directory: string): Host => ({
		...fileHost(directory, () => state.now),
		memory: () => state.memory,
		running: (admission) => admission.pid !== undefined && !state.dead.has(admission.pid),
		sleep: async (ms) => {
			// A wait that outlasts the test's patience ends it, as a cancelled caller's would.
			if (state.now >= state.stop) throw new Error("still waiting");
			sleeps.push(ms);
			state.now += ms;
		},
	});
	const deps: AdmissionDependencies = {
		limits: { slots: 2, memory: 4 * GiB },
		gate: ledger(tempDir()),
		usable,
		agents: ledger(tempDir()),
		notice: (text) => notices.push(text),
	};
	const gated = (admissions: Admission[]) => deps.gate.publish(deps.gate.ledger(), admissions);
	/** Whether one more agent is admitted without waiting. */
	const atOnce = async (held?: number) => {
		state.stop = state.now;
		try {
			await admit(deps, signal, held);
			return true;
		} catch (error) {
			if ((error as Error).message !== "still waiting") throw error;
			return false;
		}
	};
	return { state, sleeps, notices, deps, gated, atOnce };
}

test("a fan-out fills the host's memory, and each agent frees its share once it would have built", async () => {
	const { state, deps, sleeps, notices, atOnce } = host();
	state.memory = 15 * GiB;
	// 15 GiB less 0, 1, and 2 agents not yet building still leaves one command's 4 GiB; a fourth would not.
	expect([await atOnce(), await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, true, false]);
	// The fourth waits, and starts once the first three no longer count.
	state.stop = Infinity;
	await admit(deps, signal);
	expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(PENDING_MS);
	expect(new Set(sleeps)).toEqual(new Set([AGENT_POLL_MS]));
	// Each waiting call names what it waits for once, however long it waits.
	expect(notices.filter((text) => text.startsWith("waiting"))).toEqual(
		Array(2).fill("waiting for free memory before starting an agent"),
	);
});

test("each agent not yet building takes one command's memory", async () => {
	const { state, atOnce } = host();
	state.memory = 9 * GiB;
	expect([await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, false]);
});

test("agents start whatever the gate's slots and queue hold, while memory has room", async () => {
	const { state, gated, atOnce } = host();
	state.memory = 9 * GiB;
	// Every slot taken and callers queued hold back only gated work.
	gated([
		{ id: "build", at: state.now, ...me },
		{ id: "test", at: state.now, ...me },
		{ id: "queued", at: state.now, ...me, queued: "finish" },
	]);
	expect([await atOnce(), await atOnce(), await atOnce()]).toEqual([true, true, false]);
});

test("where available memory cannot be read, as on macOS, usable memory bounds agents", async () => {
	const { state, atOnce } = host(16 * GiB);
	state.memory = Infinity;
	// 16 GiB less 0 to 3 agents not yet building still leaves one command's 4 GiB; a fifth would not.
	const admitted: boolean[] = [];
	for (let agent = 0; agent < 5; agent++) admitted.push(await atOnce());
	expect(admitted).toEqual([true, true, true, true, false]);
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

test.each([true, false])("pre-launch waits without a session respect hostMetrics=%s", async (enabled) => {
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
	state.memory = 0;
	deps.agents.sleep = async (ms) => {
		state.now += ms;
		state.memory = Infinity;
	};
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
			waitReason: "memory",
		},
	]);
});
