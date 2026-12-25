import { ptr } from "bun:ffi";
import { afterEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { constants, hostname } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseHostLogEntry, SHIM_FIRST } from "@kixel-ai/quest-core";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admission } from "../src/ci/admission";
import {
	type Admission,
	type AdmitOptions,
	accountHome,
	admit,
	alive,
	bound,
	COLD_CPU,
	COMMAND_MEMORY,
	claimDirectory,
	coldCharge,
	commandMemory,
	cpuPressure,
	darwinMemory,
	direct,
	fileHost,
	GROUP_TREE,
	gate,
	group,
	type Host,
	hold,
	hostLimits,
	inside,
	job,
	LEDGER_VERSION,
	LIBC,
	type Limits,
	linuxMemory,
	memoryPressure,
	type Owner,
	owner,
	POLL_MS,
	PRESSURE,
	passwdDir,
	processStart,
	RAMP_MS,
	REFRESH_MS,
	RUNAWAY_MEMORY_SHARE,
	recordedUsage,
	release,
	STARVE_MS,
	scope,
	spawnedHome,
	stageTier,
	type Tier,
	type Wait,
	waitNotice,
	workingSet,
} from "../src/ci/gate";
import { DEFAULT_TIMEOUT, EXPIRED, gateLifetime } from "../src/ci/gate-lifetime";
import {
	deadline,
	fileRuns,
	LIGHT_CPU,
	LIGHT_MEMORY,
	LIGHT_MS,
	light,
	QUICK_RUNS,
	RECENT_RUNS,
	type Runs,
} from "../src/ci/gate-runs";
import { withPeak } from "../src/ci/job";
import { argumentBoundary } from "../src/commands/arguments";
import { main } from "../src/main";
import { readWaits } from "../src/pr/waits";
import { foregroundStat, forwards, type GroupProbe, interrupts, signalGroup, statProcess } from "../src/sys/interrupt";
import { requireProgram } from "../src/sys/program";
import {
	cgroupUsage,
	ciSlice,
	cpuDelegated,
	measuredRun,
	alive as ownerAlive,
	questScope,
	START_LIMIT,
	scopeGroup,
} from "../src/sys/supervise";
import { created, onTerminal, onTestEnd, pipeReceipt, run, signalled, tempDir } from "./fixture";
import { waitForScopeRemoval } from "./scope-removal";

const GiB = 2 ** 30;

/** `systemctl --user show background.slice -p MemoryMax,MemoryHigh`'s output for these values. */
const shown = (max: string | number = "infinity", high: string | number = "infinity") =>
	`MemoryMax=${max}\nMemoryHigh=${high}\n`;

/** A systemd probe for a test whose slice exists, so its files, not systemd, must answer. */
const noSlice = () => {
	throw new Error("asked systemd for a slice with a cgroup");
};

/** How this process's gate records itself in an admission. */
const me = { pid: process.pid, start: processStart(process.pid) };

/** What a ledger file keeps of `me`: JSON drops a start that Windows cannot read. */
const recorded = Object.fromEntries(Object.entries(me).filter(([, value]) => value !== undefined));

afterEach(() => unstubAllEnvs());

test("the CPU budget is twice the host's CPUs, and an unknown command is charged as cold", () => {
	// Every host CPU counts, rather than the process's affinity, and all of a background.slice's cap.
	expect(hostLimits(32, 24 * GiB)).toEqual({ cpu: 2 * 32, memory: 24 * GiB });
	expect(hostLimits().cpu).toBeGreaterThanOrEqual(2);
	expect(coldCharge({ cpu: 64, memory: 64 * GiB })).toEqual({ cpu: COLD_CPU, memory: COMMAND_MEMORY });
	// A small host still charges within its CPU budget, and a quarter of its memory.
	expect(coldCharge({ cpu: 2, memory: 2 * GiB })).toEqual({ cpu: 2, memory: GiB / 2 });
});

test("working sets never queue a command: available memory alone bounds them", async () => {
	// Two commands each charged more than the host's usable memory start side by side while memory is available.
	const host = testHost(tempDir(), { now: 0, memory: Infinity });
	const limits = { cpu: 4, memory: 16 * GiB };
	const heavy = { cpu: 1, memory: 32 * GiB };
	expect(await atOnce(limits, host, { charge: heavy })).toBe("started");
	expect(await atOnce(limits, host, { charge: heavy })).toBe("started");
	// Once available memory runs short, the next one waits for memory, not in the queue.
	host.memory = () => 63 * GiB;
	expect(await atOnce(limits, host, { charge: heavy })).toBe("memory");
});

/** A charge of one CPU and one GiB. */
const unit = { cpu: 1, memory: GiB };

/** Real clock and ledger, independent of host contention. */
function unlimitedHost(): Host {
	return { ...fileHost(tempDir()), memory: () => Infinity, cpuPressure: () => null, pressure: () => 0 };
}

/** A real ledger in `directory`, with memory, pressure, and a clock the test controls. */
function testHost(
	directory: string,
	state: { now: number; memory: number; pressure?: number },
	events: string[] = [],
): Host {
	return {
		...fileHost(directory, () => state.now),
		memory: () => state.memory,
		idleFloor: true,
		cpuPressure: () => null,
		pressure: () => state.pressure ?? 0,
		sleep: async (ms) => {
			events.push(`sleep ${ms}`);
			state.now += ms;
		},
	};
}

const signal = new AbortController().signal;

/** Admit with `options` on `host`, logging each wait to `events`. */
const admitted = (limits: Limits, host: Host, events: string[], options: AdmitOptions = {}) =>
	admit(limits, host, signal, { ...options, waiting: (wait) => events.push(wait.reason) });

/** Whether a caller with `options` starts on `host` without waiting, else what it first waited on. */
async function atOnce(limits: Limits, host: Host, options: AdmitOptions = {}): Promise<string> {
	const events: string[] = [];
	const sleep = host.sleep;
	host.sleep = async () => {
		throw new Error("waited");
	};
	try {
		await admitted(limits, host, events, options);
		return "started";
	} catch (error) {
		if ((error as Error).message !== "waited") throw error;
		return events[0]!;
	} finally {
		host.sleep = sleep;
	}
}

test("commands fill the budgets at once, and the next caller starts within a poll of one's release", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: Infinity };
	const limits = { cpu: 4, memory: 64 * GiB };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	const charge = { cpu: 2, memory: GiB };
	const first = await admitted(limits, host, events, { charge });
	await admitted(limits, host, events, { charge });
	expect(events).toEqual([]);
	// A third waits for room; the first command ends during its poll.
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		release(host, first.id);
	};
	const third = await admitted(limits, host, events, { charge });
	expect(events).toEqual(["queue", `sleep ${POLL_MS}`]);
	expect(third.waited).toEqual({ load: 0, queue: POLL_MS, memory: 0 });
	const running = host.ledger().admissions.map((entry) => entry.id);
	expect(running).toHaveLength(2);
	expect(running).not.toContain(first.id);
	expect(running).toContain(third.id);
});

test("a queued caller learns its place each time it waits, as those ahead of it start or leave", async () => {
	const state = { now: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	// A build fills the budget, and two callers queued before this one.
	const entries = [
		{ id: "build", at: 0, ...recorded, cpu: 2, memory: GiB },
		{ id: "a", at: 0, ...recorded, ...unit, queued: "start" as const },
		{ id: "b", at: 0, ...recorded, ...unit, queued: "start" as const },
	];
	expect(host.publish(host.ledger(), entries)).toBe(true);
	const waits: Wait[] = [];
	const leave = ["a", "b", "build"];
	host.sleep = async () => {
		state.now += POLL_MS;
		release(host, leave.shift()!);
	};
	await admit({ cpu: 2, memory: 64 * GiB }, host, signal, { charge: unit, waiting: (wait) => waits.push(wait) });
	expect(waits).toEqual([
		{ reason: "queue", ahead: 2, queued: 3, running: 1 },
		{ reason: "queue", ahead: 1, queued: 2, running: 1 },
		{ reason: "queue", ahead: 0, queued: 1, running: 1 },
	]);
	expect(waitNotice(waits[0]!)).toBe(
		"quest gate: waiting for room in the host's CPU budget (2 ahead of 3 queued, 1 running)",
	);
});

test.skipIf(process.platform === "win32")(
	"a gate whose caller exits while it queues says where it waits, then leaves the queue",
	async () => {
		const dir = tempDir();
		const ledger = join(dir, "ledger");
		// A command charged past any host's CPU budget runs as this test, so the gate below waits behind it.
		const blocker = { id: "blocker", at: Date.now(), ...recorded, cpu: 1e6, memory: 0 };
		expect(fileHost(ledger).publish(fileHost(ledger).ledger(), [blocker])).toBe(true);
		const gateModule = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
		const runsModule = fileURLToPath(new URL("../src/ci/gate-runs.ts", import.meta.url));
		const script = `
			const { fileHost, gate } = await import(${quote(gateModule)});
			const { fileRuns } = await import(${quote(runsModule)});
			const host = { ...fileHost(${quote(ledger)}), memory: () => Infinity, cpuPressure: () => null, pressure: () => 0 };
			process.exitCode = await gate([process.execPath, "-e", ""], { host, runs: fileRuns(${quote(join(dir, "runs"))}) });
		`;
		// The gate's caller, which a harness stopping a background task kills, leaving the gate behind.
		const caller = spawn(
			process.execPath,
			[
				"-e",
				`require("node:child_process").spawn(process.execPath, ["-e", ${quote(script)}], { stdio: "inherit" });
				setInterval(() => {}, 1000);`,
			],
			{
				stdio: ["ignore", "ignore", "pipe"],
				env: { ...process.env, QUEST_GATE_ADMITTED: "", QUEST_GATE_PRIORITY: "", QUEST_GATE_STAGE: "" },
			},
		);
		let stderr = "";
		caller.stderr.setEncoding("utf8");
		// The gate holds the pipe too, so it closes only once the gate exits.
		const closed = once(caller.stderr, "close");
		await new Promise<void>((resolve) =>
			caller.stderr.on("data", (data: string) => {
				stderr += data;
				if (stderr.includes("running)\n")) resolve();
			}),
		);
		expect(stderr.split("\n").filter((line) => line.startsWith("quest gate: waiting"))).toEqual([
			"quest gate: waiting for room in the host's CPU budget (0 ahead of 1 queued, 1 running)",
		]);
		const queued = fileHost(ledger).ledger().admissions;
		expect(queued.map(({ queued }) => queued)).toEqual([undefined, "start"]);
		caller.kill("SIGKILL");
		await closed;
		expect(fileHost(ledger).ledger().admissions).toEqual([blocker]);
	},
);

test("a command's charge frees as soon as its gate ends, however recently it was admitted", async () => {
	const exited = spawnSync(process.execPath, ["-e", ""]).pid;
	expect(alive(process.pid)).toBe(true);
	expect(alive(exited)).toBe(false);
	const directory = tempDir();
	const state = { now: REFRESH_MS, memory: Infinity };
	const host = testHost(directory, state);
	expect(
		host.publish(host.ledger(), [
			{ id: "ended", at: REFRESH_MS, pid: exited, ...unit },
			{ id: "reused", at: REFRESH_MS, pid: process.pid, start: "an earlier process", ...unit },
			// A gate whose start is unknown, as on Windows, that stopped refreshing its admission.
			{ id: "unrefreshed", at: 0, pid: process.pid, ...unit },
		]),
	).toBe(true);
	const events: string[] = [];
	await admitted({ cpu: 1, memory: GiB }, testHost(directory, state, events), events, { charge: unit });
	expect(events).toEqual([]);
	expect(host.ledger().admissions).toEqual([{ id: expect.any(String), at: REFRESH_MS, ...recorded, ...unit }]);
});

test("a gate whose start is unknown keeps its admission by refreshing it while its command runs", async () => {
	const state = { now: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	const build = { id: "build", at: 0, pid: process.pid, ...unit };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	const stop = new AbortController();
	let refreshes = 0;
	host.sleep = async (ms) => {
		stop.signal.throwIfAborted();
		state.now += ms;
		// Another caller drops it as stale, as after the host slept past REFRESH_MS, while its command still runs.
		if (++refreshes === 2) expect(host.publish(host.ledger(), [])).toBe(true);
		if (refreshes === 4) {
			expect(host.ledger().admissions).toEqual([{ ...build, seen: (3 * REFRESH_MS) / 2 }]);
			// Its command ends and its gate releases it just as the sleep resolves: nothing puts it back.
			release(host, build.id);
			stop.abort();
		}
	};
	await hold(host, build, stop.signal);
	expect(host.ledger().admissions).toEqual([]);
});

test("a burst cannot all start on one reading of available memory, each claiming its own charge", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: 3 * GiB };
	const limits = { cpu: 64, memory: 64 * GiB };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	// 3 GiB holds each of two starting commands' GiB and the third's.
	for (let i = 0; i < 3; i++) await admitted(limits, host, events, { charge: unit });
	expect(events).toEqual([]);
	// A fourth waits until the first three are past RAMP_MS, by when available memory shows what they hold.
	const { waited } = await admitted(limits, host, events, { charge: unit });
	expect(events.filter((event) => event === "memory").length).toBe(RAMP_MS / POLL_MS);
	expect(waited).toEqual({ load: 0, queue: 0, memory: RAMP_MS });
	// Smaller commands claim less: six of half a GiB start on the same 3 GiB, and a seventh waits.
	const small = testHost(tempDir(), { now: 0, memory: 3 * GiB });
	const half = { cpu: 1, memory: GiB / 2 };
	const started: string[] = [];
	for (let i = 0; i < 7; i++) started.push(await atOnce(limits, small, { charge: half }));
	expect(started).toEqual([...Array(6).fill("started"), "memory"]);
});

test("a caller whose admission another caller built on before its read-back stays admitted", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: Infinity };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	const publish = host.publish;
	host.publish = (base, admissions) => {
		const published = publish(base, admissions);
		// Its admission published, but another caller's next version arrived first, so the read-back missed it.
		return published && admissions.every(({ queued }) => queued === undefined) ? false : published;
	};
	const { id } = await admitted({ cpu: 1, memory: GiB }, host, events, { charge: unit });
	expect(events).toEqual([]);
	expect(host.ledger().admissions).toEqual([{ id, at: 0, ...recorded, ...unit }]);
});

test("finish callers start before start callers that arrived earlier, until one has waited STARVE_MS", async () => {
	const limits = { cpu: 2, memory: 64 * GiB };
	const ranked = async (now: number, queued: Admission[], tier: Tier) => {
		const host = testHost(tempDir(), { now, memory: Infinity });
		// Their callers still refresh their places, which keeps them where no start is recorded, as on Windows.
		expect(
			host.publish(
				host.ledger(),
				queued.map((entry) => ({ ...entry, seen: now })),
			),
		).toBe(true);
		return atOnce(limits, host, { tier, charge: unit });
	};
	const early = { id: "early", at: 0, ...me, ...unit, queued: "start" as const };
	const fixing = { id: "fixing", at: 1, ...me, ...unit, queued: "finish" as const };
	// Room for two: a finish caller ranks second, behind the other finish caller and ahead of the start caller…
	expect(await ranked(2, [early, fixing], "finish")).toBe("started");
	// …while a start caller ranks third, behind both.
	expect(await ranked(2, [early, fixing], "start")).toBe("queue");
	// A start caller that has waited STARVE_MS ranks ahead of finish work arriving later.
	const later = { ...early, id: "later" };
	expect(await ranked(STARVE_MS - 1, [early, later], "finish")).toBe("started");
	expect(await ranked(STARVE_MS + 1, [early, later], "finish")).toBe("queue");
});

test("a clock stepped backward keeps callers already queued ahead of later arrivals", async () => {
	const state = { now: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	// Queued half an hour ahead of a clock since stepped back.
	const early = { id: "early", at: 30 * 60_000, seen: 30 * 60_000, ...me, ...unit, queued: "finish" as const };
	expect(host.publish(host.ledger(), [early])).toBe(true);
	// Dated now, it still ranks first, ahead of a finish caller arriving now.
	expect(await atOnce({ cpu: 1, memory: 64 * GiB }, host, { tier: "finish", charge: unit })).toBe("queue");
	expect(host.ledger().admissions).toEqual([{ ...early, at: 0, seen: 0 }]);
});

test("callers queued at the same moment rank in the ledger's order, which every caller reads alike", async () => {
	const state = { now: 0, memory: Infinity };
	const events: string[] = [];
	const host = testHost(tempDir(), state, events);
	const publish = host.publish;
	host.publish = (base, admissions) => {
		const published = publish(base, admissions);
		// Another caller queues behind this one's place within the same millisecond.
		if (published && admissions.some(({ queued }) => queued !== undefined) && base.admissions.length === 0) {
			const ledger = host.ledger();
			expect(
				publish(ledger, [...ledger.admissions, { id: "tied", at: 0, ...recorded, ...unit, queued: "start" }]),
			).toBe(true);
		}
		return published;
	};
	await admitted({ cpu: 1, memory: GiB }, host, events, { charge: unit });
	expect(events).toEqual([]);
	expect(host.ledger().admissions.map(({ id }) => id)).toEqual(["tied", expect.any(String)]);
});

test("the head of the queue starts with only light commands running, however large its charge", async () => {
	const host = testHost(tempDir(), { now: 0, memory: 8 * GiB });
	const limits = { cpu: 4, memory: 16 * GiB };
	const backfill = { id: "lint", at: 0, ...recorded, cpu: 1, memory: GiB / 4, light: true as const };
	expect(host.publish(host.ledger(), [backfill])).toBe(true);
	// It needs at most one command's memory available, not its whole charge.
	expect(await atOnce(limits, host, { charge: { cpu: 64, memory: 32 * GiB } })).toBe("started");
	// Anything behind it waits for room.
	expect(await atOnce(limits, host, { charge: unit })).toBe("queue");
});

test("a priority caller skips the queue and the budgets, waits only for memory, and counts against the rest", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: 0, pressure: 100 };
	const limits = { cpu: 1, memory: 64 * GiB };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	const build = { id: "build", at: 0, ...recorded, ...unit };
	const waiting = { id: "waiting", at: 0, ...recorded, ...unit, queued: "finish" as const };
	expect(host.publish(host.ledger(), [build, waiting])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		state.memory = 8 * GiB;
	};
	// Memory pressure holds every caller but a priority one.
	const { id, waited } = await admitted(limits, host, events, { lane: "priority", charge: unit });
	expect(events).toEqual(["memory", `sleep ${POLL_MS}`]);
	expect(waited).toEqual({ load: 0, queue: 0, memory: POLL_MS });
	expect(host.ledger().admissions).toEqual([build, waiting, { id, at: POLL_MS, ...recorded, ...unit }]);
	// Once the build ends, its admission still holds the only CPU.
	release(host, "build");
	release(host, "waiting");
	state.pressure = 0;
	expect(await atOnce(limits, host, { charge: unit })).toBe("queue");
	// A cancelled caller leaves the queue at once.
	expect(host.ledger().admissions).toEqual([{ id, at: POLL_MS, ...recorded, ...unit }]);
});

test("a light command backfills only what the head of the queue cannot use, within the budgets", async () => {
	const limits = { cpu: 4, memory: 64 * GiB };
	const light = { lane: "light" as const, charge: { cpu: 1, memory: GiB / 4 } };
	const build = { id: "build", at: 0, ...recorded, cpu: 2, memory: GiB };
	const queued = (cpu: number) => ({
		id: "head",
		at: 0,
		seen: 0,
		...me,
		cpu,
		memory: GiB,
		queued: "finish" as const,
	});
	const host = (...entries: Admission[]) => {
		const host = testHost(tempDir(), { now: 0, memory: Infinity });
		expect(host.publish(host.ledger(), entries)).toBe(true);
		return host;
	};
	// Nothing queued: it takes free room.
	expect(await atOnce(limits, host(build), light)).toBe("started");
	// The head needs more than the build leaves, so the light command takes some of it meanwhile.
	expect(await atOnce(limits, host(build, queued(3)), light)).toBe("started");
	// A quick command, on fewer runs, never passes the head, and one running is no light command to it.
	const quick = { ...light, lane: "quick" as const };
	expect(await atOnce(limits, host(build, queued(3)), quick)).toBe("queue");
	const guessed = host();
	expect(await atOnce(limits, guessed, quick)).toBe("started");
	expect(await atOnce(limits, guessed, { charge: { cpu: 4, memory: GiB } })).toBe("queue");
	// A head that fits beside the build is not delayed, even once only light commands hold the rest.
	const busy = host(build, queued(2), { id: "lint", at: 0, ...recorded, cpu: 1, memory: GiB / 4, light: true });
	expect(await atOnce(limits, busy, light)).toBe("queue");
	// Backfill stays within the budgets.
	expect(await atOnce(limits, host({ ...build, cpu: 4 }, queued(8)), light)).toBe("queue");
	// It still waits for its memory and under memory pressure.
	const short = host(build);
	short.memory = () => GiB / 8;
	expect(await atOnce(limits, short, light)).toBe("memory");
	const pressed = host(build);
	pressed.pressure = () => PRESSURE;
	expect(await atOnce(limits, pressed, light)).toBe("memory");
});

test("a light caller holds its place, so later arrivals cannot pass it however long it waits", async () => {
	const host = testHost(tempDir(), { now: 0, memory: Infinity });
	const build = { id: "build", at: 0, ...recorded, cpu: 3, memory: GiB };
	const check = { id: "check", at: 0, seen: 0, ...me, cpu: 1, memory: GiB / 4, queued: "finish" as const };
	expect(host.publish(host.ledger(), [build, check])).toBe(true);
	// One CPU is free: the light check ranked ahead takes it, not a build arriving later.
	expect(await atOnce({ cpu: 4, memory: 64 * GiB }, host, { charge: unit })).toBe("queue");
});

test("an idle queue's head and a priority caller need at most one command's memory, and the head ignores pressure", async () => {
	const limits = { cpu: 4, memory: 64 * GiB };
	const huge = { cpu: 4, memory: 32 * GiB };
	// 5 GiB free covers one command's 4 GiB, though not a recorded 32 GiB peak.
	const host = testHost(tempDir(), { now: 0, memory: 5 * GiB, pressure: 100 });
	expect(await atOnce(limits, host, { lane: "priority", charge: huge })).toBe("started");
	const idle = testHost(tempDir(), { now: 0, memory: 5 * GiB, pressure: 100 });
	// Pressure the gate did not cause cannot hold an idle queue forever.
	expect(await atOnce(limits, idle, { charge: huge })).toBe("started");
	// With a command running, pressure holds the next one.
	expect(await atOnce({ cpu: 64, memory: 64 * GiB }, idle, { charge: { cpu: 1, memory: 0 } })).toBe("memory");
});

test("where the host has no idle floor, as on macOS, an idle queue's head starts whatever memory reads", async () => {
	const limits = { cpu: 64, memory: 64 * GiB };
	const host = { ...testHost(tempDir(), { now: 0, memory: 0 }), idleFloor: false };
	expect(await atOnce(limits, host, { charge: unit })).toBe("started");
	// With a command running, the next one still waits for its memory.
	expect(await atOnce(limits, host, { charge: unit })).toBe("memory");
	// So does a light command beside another, so a burst of them is still paced.
	const check = { lane: "light" as const, charge: { cpu: 1, memory: LIGHT_MEMORY } };
	const light = { ...testHost(tempDir(), { now: 0, memory: 0 }), idleFloor: false };
	expect(await atOnce(limits, light, check)).toBe("started");
	expect(await atOnce(limits, light, check)).toBe("memory");
	// A host with the floor holds even its idle head.
	expect(await atOnce(limits, testHost(tempDir(), { now: 0, memory: 0 }), { charge: unit })).toBe("memory");
});

test("a queued caller waits for the memory of every caller ranked ahead, as well as its own", async () => {
	const state = { now: RAMP_MS, memory: GiB };
	const host = testHost(tempDir(), state);
	const limits = { cpu: 64, memory: 64 * GiB };
	// A build past its ramp keeps this caller from heading the queue, and a finish caller ahead waits for memory.
	const build = { id: "build", at: 0, ...recorded, ...unit };
	const ahead = { id: "ahead", at: 0, seen: RAMP_MS, ...me, ...unit, queued: "finish" as const };
	expect(host.publish(host.ledger(), [build, ahead])).toBe(true);
	// One GiB available is the caller ahead's, not this one's.
	expect(await atOnce(limits, host, { charge: unit })).toBe("memory");
	expect(await atOnce(limits, host, { lane: "quick", charge: unit })).toBe("memory");
	// A light command needs only its own, beside the one light command just admitted.
	const check = { lane: "light" as const, charge: { cpu: 1, memory: GiB / 4 } };
	state.memory = GiB / 2;
	expect(await atOnce(limits, host, check)).toBe("started");
	expect(await atOnce(limits, host, check)).toBe("started");
	// Its admission claims its memory from those ahead for LIGHT_MS, not RAMP_MS.
	state.memory = 2 * GiB;
	expect(await atOnce(limits, host, { charge: unit })).toBe("memory");
	state.now += LIGHT_MS;
	expect(await atOnce(limits, host, { charge: unit })).toBe("started");
});

test("a burst of light commands cannot all start on one reading of available memory", async () => {
	const state = { now: 0, memory: 2 * GiB };
	const host = testHost(tempDir(), state);
	const limits = { cpu: 64, memory: 64 * GiB };
	const check = { lane: "light" as const, charge: { cpu: 1, memory: LIGHT_MEMORY } };
	const started: string[] = [];
	for (let i = 0; i < 5; i++) started.push(await atOnce(limits, host, check));
	// 2 GiB holds four of them, each claiming its memory until it shows in the reading.
	expect(started).toEqual([...Array(4).fill("started"), "memory"]);
	// Each ends within LIGHT_MS, so it claims its memory only that long.
	state.now += LIGHT_MS;
	expect(await atOnce(limits, host, check)).toBe("started");
});

test("a caller with room waits for its memory floor", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: GiB - 1 };
	const limits = { cpu: 4, memory: 4 * GiB };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	let polls = 0;
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		if (++polls === 3) state.memory = GiB;
	};
	// The head of an empty host needs one command's memory: a quarter of this small host's.
	const { waited } = await admitted(limits, host, events);
	expect(events).toEqual(["memory", `sleep ${POLL_MS}`, "memory", `sleep ${POLL_MS}`, "memory", `sleep ${POLL_MS}`]);
	expect(waited).toEqual({ load: 0, queue: 0, memory: 3 * POLL_MS });
});

test("a caller that stalls after reading memory decides again on a fresh reading", async () => {
	const state = { now: 0, memory: Infinity };
	const events: string[] = [];
	const host = testHost(tempDir(), state, events);
	// A build runs, so the caller is not an idle queue's head, which ignores pressure.
	const build = { id: "build", at: 0, ...recorded, cpu: 1, memory: 0 };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	let readings = 0;
	let stalled = false;
	host.memory = () => {
		readings++;
		return Infinity;
	};
	host.pressure = () => {
		// Descheduled for ten seconds right after its first reading.
		if (!stalled) state.now += 10_000;
		stalled = true;
		return 0;
	};
	const { id } = await admitted({ cpu: 2, memory: GiB }, host, events, { charge: unit });
	expect(events).toEqual([]);
	expect(readings).toBe(2);
	expect(host.ledger().admissions).toEqual([build, { id, at: 10_000, ...recorded, ...unit }]);
	// A reading that is itself slow, as a spawn on a busy host, still admits on its own result.
	const slow = testHost(tempDir(), state);
	slow.memory = () => {
		state.now += 10_000;
		return Infinity;
	};
	expect(await atOnce({ cpu: 1, memory: GiB }, slow, { charge: unit })).toBe("started");
});

test("a place frees once its gate ends or its caller cancels, or REFRESH_MS after its last refresh without a start", async () => {
	const limits = { cpu: 1, memory: GiB };
	const exited = spawnSync(process.execPath, ["-e", ""]).pid;
	const directory = tempDir();
	const state = { now: REFRESH_MS, memory: Infinity };
	const host = testHost(directory, state);
	expect(
		host.publish(host.ledger(), [
			{ id: "ended", at: 0, pid: exited, ...unit, queued: "finish" },
			{ id: "reused", at: 0, pid: process.pid, start: "an earlier process", ...unit, queued: "finish" },
			{ id: "unrefreshed", at: 0, pid: process.pid, ...unit, queued: "finish" },
			{ id: "stale", at: 0, seen: 0, pid: process.pid, ...unit, queued: "finish" },
		]),
	).toBe(true);
	const events: string[] = [];
	await admitted(limits, testHost(directory, state, events), events, { charge: unit });
	expect(events).toEqual([]);
	expect(host.ledger().admissions).toEqual([{ id: expect.any(String), at: REFRESH_MS, ...recorded, ...unit }]);
	// A place refreshed within REFRESH_MS still holds.
	const fresh = { id: "fresh", at: 0, seen: REFRESH_MS / 2, pid: process.pid, ...unit, queued: "finish" as const };
	const queued = testHost(tempDir(), state);
	expect(queued.publish(queued.ledger(), [fresh])).toBe(true);
	expect(await atOnce(limits, queued, { charge: unit })).toBe("queue");
	expect(queued.ledger().admissions).toEqual([fresh]);
});

test("a burst that all read the ledger before any records admits only what the budgets allow", async () => {
	const directory = tempDir();
	const state = { now: 0, memory: Infinity };
	const late = testHost(directory, state);
	const publish = late.publish;
	let raced = false;
	late.publish = (base, admissions) => {
		// Another caller read the same empty ledger and publishes first.
		if (!raced) {
			raced = true;
			const other = testHost(directory, state);
			expect(other.publish(other.ledger(), [{ id: "other", at: state.now, ...recorded, ...unit }])).toBe(true);
		}
		return publish(base, admissions);
	};
	expect(await atOnce({ cpu: 1, memory: GiB }, late, { charge: unit })).toBe("queue");
});

test("a stalled caller cannot publish into a version already pruned", () => {
	const directory = tempDir();
	const host = fileHost(directory, () => 0);
	expect(host.publish(host.ledger(), [{ id: "a", at: 0, ...unit }])).toBe(true);
	const stale = host.ledger();
	for (const id of ["b", "c"]) {
		const base = host.ledger();
		expect(host.publish(base, [...base.admissions, { id, at: 0, ...unit }])).toBe(true);
	}
	expect(readdirSync(directory)).toEqual(["3"]);
	// Version 2 is free again, but outside the ledger's history.
	expect(host.publish(stale, [...stale.admissions, { id: "stale", at: 0, ...unit }])).toBe(false);
	expect(readdirSync(directory)).toEqual(["3"]);
	expect(host.ledger().admissions.map(({ id }) => id)).toEqual(["a", "b", "c"]);
});

test("a waiting caller wakes as soon as another publishes, rather than after its poll", async () => {
	const directory = tempDir();
	const host = fileHost(directory, () => 0);
	const other = fileHost(directory, () => 0);
	expect(host.publish(host.ledger(), [{ id: "a", at: 0, ...unit }])).toBe(true);
	const { version } = host.ledger();
	// An hour-long poll, which the test's timeout would fail, so only a publish can end these.
	const hour = 60 * 60_000;
	let woke = false;
	const waiters = Promise.all(Array.from({ length: 5 }, () => host.sleep(hour, signal, version))).then(() => {
		woke = true;
	});
	// Bun can miss directory events while starting a watcher, where the poll would wake the caller, so publish until
	// the watch reports one.
	while (!woke) {
		expect(other.publish(other.ledger(), [])).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	await waiters;
	// A publish before the wait began, as between a caller's read and its sleep, wakes it at once.
	await host.sleep(hour, signal, version);
});

test("a waiting caller polls where it cannot watch the ledger, and cancels at once", async () => {
	// No caller has published, so the directory does not exist yet.
	const host = fileHost(join(tempDir(), "ledger"), () => 0);
	await host.sleep(1, signal, 0);
	const controller = new AbortController();
	const waiting = host.sleep(60 * 60_000, controller.signal, 0);
	controller.abort(new Error("cancelled"));
	await expect(waiting).rejects.toThrow("cancelled");
	const watched = fileHost(tempDir(), () => 0);
	const cancelled = new AbortController();
	const pending = watched.sleep(60 * 60_000, cancelled.signal, 0);
	cancelled.abort(new Error("cancelled"));
	await expect(pending).rejects.toThrow("cancelled");
});

test("a caller that dies mid-admission blocks no one", async () => {
	const directory = tempDir();
	// Drafts age by file time, so this clock is the real one.
	const state = { now: Date.now(), memory: Infinity };
	const host = testHost(directory, state);
	// One caller died after publishing, another before it could link its draft.
	const exited = spawnSync(process.execPath, ["-e", ""]).pid;
	expect(host.publish(host.ledger(), [{ id: "dead", at: state.now, pid: exited, ...unit }])).toBe(true);
	const draft = join(directory, "dead.tmp");
	writeFileSync(draft, "[");
	utimesSync(draft, new Date(state.now - 2 * REFRESH_MS), new Date(state.now - 2 * REFRESH_MS));
	writeFileSync(join(directory, "live.tmp"), "[");
	const events: string[] = [];
	await admitted({ cpu: 1, memory: GiB }, testHost(directory, state, events), events, { charge: unit });
	expect(events).toEqual([]);
	// The stale draft is gone; one still being written stays.
	expect(readdirSync(directory).sort()).toEqual(["3", "live.tmp"]);
	// A version cut short, as by power loss, reads as empty rather than wedging every caller.
	writeFileSync(join(directory, "100"), "");
	expect(host.ledger()).toEqual({ version: 100, admissions: [] });
	// So does one whose entries carry no charge.
	writeFileSync(join(directory, "101"), JSON.stringify([{ id: "uncharged", at: 0 }]));
	expect(host.ledger()).toEqual({ version: 101, admissions: [] });
});

test("the queue's stage comes from QUEST_GATE_STAGE, and an unknown one fails", () => {
	expect(stageTier({})).toBe("start");
	expect(stageTier({ QUEST_GATE_STAGE: "" })).toBe("start");
	expect(stageTier({ QUEST_GATE_STAGE: "start" })).toBe("start");
	expect(stageTier({ QUEST_GATE_STAGE: "finish" })).toBe("finish");
	expect(() => stageTier({ QUEST_GATE_STAGE: "land" })).toThrow('QUEST_GATE_STAGE must be finish or start, not "land"');
});

test("concurrent processes never overcommit the budgets, and admit every caller", async () => {
	const directory = tempDir();
	const ledger = join(directory, "ledger");
	const go = join(directory, "go");
	const gate = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
	// Each caller waits for the others, then races for one of 3 CPUs, holds it briefly, and releases it. Each reports
	// when it held the CPU, by the clock read after admission and before release, and its admission's ID.
	const script = `
		const { existsSync } = await import("node:fs");
		const { admit, fileHost, release } = await import(${JSON.stringify(gate)});
		console.log("ready");
		while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 2));
		const host = { ...fileHost(${JSON.stringify(ledger)}), memory: () => Infinity, cpuPressure: () => null, pressure: () => 0 };
		const { id } = await admit({ cpu: 3, memory: 1 }, host, new AbortController().signal, {
			charge: { cpu: 1, memory: 0 },
		});
		// Every process reads the same wall clock, which per-process high-resolution origins do not share.
		const start = Date.now();
		await new Promise((resolve) => setTimeout(resolve, 20));
		const end = Date.now();
		release(host, id);
		console.log(JSON.stringify({ id, start, end }));
	`;
	const callers = Array.from({ length: 12 }, () => {
		const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		const ready = new Promise<void>((resolve) =>
			child.stdout.on("data", (data: string) => {
				stdout += data;
				if (stdout.includes("ready\n")) resolve();
			}),
		);
		// `close` waits for stdout to drain, which `exit` does not.
		return { ready, exited: once(child, "close").then(([code]) => ({ code, stdout })) };
	});
	await Promise.all(callers.map(({ ready }) => ready));
	writeFileSync(go, "");
	const results = await Promise.all(callers.map(({ exited }) => exited));
	expect(results.map(({ code }) => code)).toEqual(Array(12).fill(0));
	const held: { id: string; start: number; end: number }[] = results.map(({ stdout }) =>
		JSON.parse(stdout.split("\n")[1]),
	);
	expect(new Set(held.map(({ id }) => id)).size).toBe(12);
	// At each start, at most 3 holds overlap, that one included. A hold's clock reads lie inside its admission, so a
	// release and the next admission in the same millisecond never overlap here.
	for (const { start } of held)
		expect(held.filter((other) => other.start <= start && other.end > start).length).toBeLessThanOrEqual(3);
	// Every caller released its charge.
	expect(fileHost(ledger).ledger().admissions).toEqual([]);
});

test("cancelling a waiting caller rejects admission and leaves the queue", async () => {
	const controller = new AbortController();
	// Its clock matches the entry's, which without a start, as on Windows, would otherwise have expired.
	const file = fileHost(tempDir(), () => 0);
	file.publish(file.ledger(), [{ id: "build", at: 0, ...me, ...unit }]);
	const busy: Host = {
		...file,
		memory: () => Infinity,
		cpuPressure: () => null,
		pressure: () => 0,
		sleep: async () => {
			busy.now = () => 41;
			controller.abort(new Error("cancelled"));
		},
	};
	const waited = { load: 0, queue: 0, memory: 0 };
	await expect(admit({ cpu: 1, memory: GiB }, busy, controller.signal, { charge: unit, waited })).rejects.toThrow(
		"cancelled",
	);
	expect(waited).toEqual({ load: 0, queue: 41, memory: 0 });
	expect(file.ledger().admissions.map(({ id }) => id)).toEqual(["build"]);
});

test("a command whose last runs were all short and light backfills, until one runs long or heavy", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	let memory = Infinity;
	// Its clock matches the entries', which without a start, as on Windows, would otherwise have expired.
	const host: Host = {
		...fileHost(tempDir(), () => 0),
		memory: () => memory,
		cpuPressure: () => null,
		pressure: () => 0,
	};
	// A build holds one CPU, and the head of the queue needs more than any host has.
	const entries = [
		{ id: "build", at: 0, ...me, ...unit },
		{ id: "head", at: 0, ...me, cpu: 1e6, memory: GiB, queued: "finish" as const },
	];
	expect(host.publish(host.ledger(), entries)).toBe(true);
	// An admission poll fails the run; a running command's refresh (see `hold`) waits for the command to end.
	host.sleep = (ms, signal) =>
		ms === POLL_MS
			? Promise.reject(new Error("waited"))
			: new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	const runs = fileRuns(join(tempDir(), "runs"));
	const command = [process.execPath, "-e", ""];
	const work = { command, cwd: process.cwd(), units: process.env.QUEST_UNITS };
	const short = { ms: 1000, cpu: 0.5, memory: 64 * 2 ** 20, ok: true };
	// With fewer than RECENT_RUNS short runs, it waits in the queue.
	for (let run = 1; run < RECENT_RUNS; run++) runs.record(work, short);
	await expect(gate(command, { host, runs })).rejects.toThrow("waited");
	runs.record(work, short);
	expect(await gate(command, { host, runs })).toBe(0);
	// It backfilled beside the build and released its charge, and its run was recorded with what it used.
	expect(host.ledger().admissions).toEqual(entries.map((entry) => ({ ...entry, ...recorded })));
	const last = runs.read(work).at(-1)!;
	expect(last.ms).toBeLessThan(LIGHT_MS);
	expect(last.cpu).toBeGreaterThanOrEqual(0);
	expect(last.memory).toBeGreaterThanOrEqual(0);
	memory = 0;
	await expect(gate(command, { host, runs })).rejects.toThrow("waited");
	memory = Infinity;
	for (const heavy of [
		{ ...short, ms: LIGHT_MS },
		{ ...short, cpu: LIGHT_CPU + 0.1 },
		{ ...short, memory: LIGHT_MEMORY + 1 },
	]) {
		for (let run = 0; run < RECENT_RUNS; run++) runs.record(work, short);
		runs.record(work, heavy);
		await expect(gate(command, { host, runs })).rejects.toThrow("waited");
	}
});

test("only a success or a run of at least LIGHT_MS teaches the next run", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	const host: Host = unlimitedHost();
	const runs = fileRuns(join(tempDir(), "runs"));
	const failing = [process.execPath, "-e", "process.exit(3)"];
	// A quick failure, such as a compile error, says nothing of what the command uses.
	expect(await gate(failing, { host, runs })).toBe(3);
	expect(runs.read({ command: failing, cwd: process.cwd(), units: process.env.QUEST_UNITS })).toEqual([]);
	const passing = [process.execPath, "-e", ""];
	expect(await gate(passing, { host, runs })).toBe(0);
	expect(runs.read({ command: passing, cwd: process.cwd(), units: process.env.QUEST_UNITS })).toEqual([
		{ ms: expect.any(Number), cpu: expect.any(Number), memory: expect.any(Number), ok: true },
	]);
});

test("a long failure still charges its use but never lengthens the default deadline", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	const host: Host = unlimitedHost();
	const runs = fileRuns(join(tempDir(), "runs"));
	// Each reading of the monotonic clock steps LIGHT_MS, so the quick failure counts as long enough to teach its use.
	let clock = 0;
	const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += LIGHT_MS));
	const failing = [process.execPath, "-e", "process.exit(3)"];
	try {
		expect(await gate(failing, { host, runs })).toBe(3);
	} finally {
		now.mockRestore();
	}
	const recent = runs.read({ command: failing, cwd: process.cwd(), units: process.env.QUEST_UNITS });
	expect(recent).toEqual([{ ms: expect.any(Number), cpu: expect.any(Number), memory: expect.any(Number), ok: false }]);
	expect(deadline(recent)).toBe(DEFAULT_TIMEOUT);
});

test("runaway OOM, SIGKILL, and expired runs record capped memory while revoking light status and keeping CPU", async () => {
	const usable = 128 * GiB;
	const cap = Math.floor(usable / RUNAWAY_MEMORY_SHARE);
	const base = { ran: LIGHT_MS, aborted: false, reason: undefined, cpuMs: 12 * LIGHT_MS, memory: 120 * GiB, usable };

	// Quick normal pass records uncapped; quick normal failure records nothing.
	expect(recordedUsage({ ...base, result: 0, ran: 50, cpuMs: 25, memory: 64 * 2 ** 20, oomKills: 0 })).toEqual({
		ms: 50,
		cpu: 0.5,
		memory: 64 * 2 ** 20,
		ok: true,
	});
	expect(recordedUsage({ ...base, result: 3, ran: 50, oomKills: 0 })).toBeNull();
	// Long normal failure records uncapped with ok: false.
	expect(recordedUsage({ ...base, result: 3, oomKills: 0 })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: 120 * GiB,
		ok: false,
	});
	// Kernel cgroup OOM caps memory and forces ok: false even if an outer wrapper caught the child's SIGKILL and exited 0,
	// and records even when shorter than LIGHT_MS so light status is revoked.
	expect(recordedUsage({ ...base, result: 0, ran: 2000, cpuMs: 2000, oomKills: 1 })).toEqual({
		ms: 2000,
		cpu: 1,
		memory: cap,
		ok: false,
	});
	// An honest heavy retry below the cap keeps its measured working set.
	expect(recordedUsage({ ...base, result: 1, memory: 20 * GiB, oomKills: 1 })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: 20 * GiB,
		ok: false,
	});
	// POSIX SIGKILL (such as systemd-oomd) caps memory, while Windows exit code 137 is treated as an ordinary exit.
	expect(recordedUsage({ ...base, result: 137, oomKills: 0, platform: "linux" })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: cap,
		ok: false,
	});
	expect(recordedUsage({ ...base, result: 137, oomKills: 0, platform: "win32" })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: 120 * GiB,
		ok: false,
	});
	// Gate deadline expiry caps runaway memory while preserving measured average CPU; short expiry is ignored; non-expiry cancellation keeps memory uncapped.
	expect(recordedUsage({ ...base, result: 143, aborted: true, reason: EXPIRED, oomKills: 0 })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: cap,
		ok: false,
	});
	expect(recordedUsage({ ...base, result: 143, ran: 100, aborted: true, reason: EXPIRED, oomKills: 0 })).toBeNull();
	expect(recordedUsage({ ...base, result: 130, aborted: true, reason: "SIGINT", oomKills: 0 })).toEqual({
		ms: LIGHT_MS,
		cpu: 12,
		memory: 120 * GiB,
		ok: false,
	});

	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	const host: Host = unlimitedHost();
	const runs = fileRuns(join(tempDir(), "runs"));
	const short = { ms: 500, cpu: 0.5, memory: 64 * 2 ** 20, ok: true };
	let clock = 0;
	const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += LIGHT_MS));
	try {
		if (process.platform !== "win32") {
			const killed = [process.execPath, "-e", 'process.kill(process.pid, "SIGKILL")'];
			const work = { command: killed, cwd: process.cwd(), units: process.env.QUEST_UNITS };
			for (let i = 0; i < RECENT_RUNS; i++) runs.record(work, short);
			expect(await gate(killed, { host, runs })).toBe(137);
			const recent = runs.read(work);
			expect(light(recent)).toBe(false);
			expect(recent.at(-1)?.ok).toBe(false);
			expect(recent.at(-1)!.memory).toBeLessThanOrEqual(Math.floor(hostLimits().memory / RUNAWAY_MEMORY_SHARE));
		}
		const timedOut = [process.execPath, "-e", "setTimeout(() => {}, 60_000)"];
		const work = { command: timedOut, cwd: process.cwd(), units: process.env.QUEST_UNITS };
		for (let i = 0; i < RECENT_RUNS; i++) runs.record(work, short);
		expect(await gate(timedOut, { host, runs, timeout: 100 })).toBe(124);
		const recent = runs.read(work);
		expect(light(recent)).toBe(false);
		expect(recent.at(-1)?.ok).toBe(false);
		expect(recent.at(-1)!.ms).toBeGreaterThanOrEqual(LIGHT_MS);
		expect(recent.at(-1)!.memory).toBeLessThanOrEqual(Math.floor(hostLimits().memory / RUNAWAY_MEMORY_SHARE));
	} finally {
		now.mockRestore();
	}
});

test("an outermost gate takes its learned deadline unless given --timeout", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	const host: Host = unlimitedHost();
	const hour = 60 * 60_000;
	// One success of 90 minutes, as under --timeout 2h, earns 3 hours.
	const runs: Runs = { read: () => [{ ms: 1.5 * hour, cpu: 0, memory: 0, ok: true }], record() {} };
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const timers = vi.spyOn(globalThis, "setTimeout");
	const deadlines = () => timers.mock.calls.map(([, ms]) => ms).filter((ms) => ms !== undefined && ms >= hour / 2);
	try {
		expect(await gate([process.execPath, "-e", ""], { host, runs })).toBe(0);
		expect(deadlines()).toEqual([3 * hour]);
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("deadline 180 minutes"));
		// An explicit --timeout wins whether shorter or longer, and announces nothing.
		for (const timeout of [hour, 4 * hour + 1]) {
			stderr.mockClear();
			timers.mockClear();
			expect(await gate([process.execPath, "-e", ""], { host, runs, timeout })).toBe(0);
			expect(deadlines()).toEqual([timeout]);
			expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("deadline"));
		}
	} finally {
		stderr.mockRestore();
		timers.mockRestore();
	}
});

test("an outermost gate releases its charge as soon as its command ends", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	const host: Host = unlimitedHost();
	const publish = host.publish;
	const published: Admission[][] = [];
	host.publish = (base, admissions) => {
		published.push(admissions);
		return publish(base, admissions);
	};
	expect(
		await gate([process.execPath, "-e", "process.exit(5)"], { host, runs: fileRuns(join(tempDir(), "runs")) }),
	).toBe(5);
	// A place, the admission in its stead with a cold charge, then the release.
	const cold = { cpu: coldCharge(hostLimits()).cpu, memory: expect.any(Number) };
	expect(published).toEqual([
		[expect.objectContaining({ queued: "start", ...cold })],
		[{ id: expect.any(String), at: expect.any(Number), ...recorded, ...cold }],
		[],
	]);
});

test("a gate under QUEST_GATE_STAGE=finish queues as finish work", async () => {
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("QUEST_GATE_STAGE", "finish");
	const host: Host = unlimitedHost();
	const places: Admission[] = [];
	const publish = host.publish;
	host.publish = (base, admissions) => {
		places.push(...admissions.filter(({ queued }) => queued !== undefined));
		return publish(base, admissions);
	};
	expect(await gate([process.execPath, "-e", ""], { host, runs: fileRuns(join(tempDir(), "runs")) })).toBe(0);
	expect(places.map(({ queued }) => queued)).toEqual(["finish"]);
});

test("CPU PSI uses the higher host or slice some percentage independently per window", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	const options = { proc, cgroups, uid: 1000 };
	expect(cpuPressure(options)).toBeNull();
	mkdirSync(join(proc, "pressure"));
	const cpu = join(proc, "pressure", "cpu");
	writeFileSync(cpu, "some avg10=16.50 avg60=5.00 avg300=1.00 total=1\nfull avg10=99.00 avg60=99.00 total=1\n");
	expect(cpuPressure(options)).toEqual({ avg10: 16.5, avg60: 5 });
	const slice = join(cgroups, "user.slice/user-1000.slice/user@1000.service/background.slice");
	mkdirSync(slice, { recursive: true });
	writeFileSync(join(slice, "cpu.pressure"), "some avg10=0.00 avg60=42.90 avg300=0.00 total=1\n");
	expect(cpuPressure(options)).toEqual({ avg10: 16.5, avg60: 42.9 });
	for (const text of ["full avg10=0 avg60=0", "some avg10=1 avg60=oops", "some avg10=101 avg60=1"]) {
		writeFileSync(cpu, text);
		expect(() => cpuPressure(options)).toThrow(/cannot read cpu pressure/);
	}
});

test("a kernel booted with PSI disabled has no CPU reading", () => {
	const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
		throw Object.assign(new Error("disabled"), { code: "EOPNOTSUPP" });
	});
	try {
		expect(cpuPressure({ proc: "/proc" })).toBeNull();
		expect(read).toHaveBeenCalled();
	} finally {
		read.mockRestore();
	}
});

test("Linux memory pressure is the higher of the host's and the background slice's avg10", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	const psi = (avg10: number) =>
		`some avg10=${avg10.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
	// A kernel without PSI reports none.
	expect(memoryPressure({ proc, cgroups, uid: 1000 })).toBe(0);
	mkdirSync(join(proc, "pressure"));
	writeFileSync(join(proc, "pressure", "memory"), psi(3.5));
	expect(memoryPressure({ proc, cgroups, uid: 1000 })).toBe(3.5);
	const slice = join(cgroups, "user.slice/user-1000.slice/user@1000.service/background.slice");
	mkdirSync(slice, { recursive: true });
	writeFileSync(join(slice, "memory.pressure"), psi(42));
	expect(memoryPressure({ proc, cgroups, uid: 1000 })).toBe(42);
	// Only the caller's slice counts, and only for commands that run in one.
	expect(memoryPressure({ proc, cgroups, uid: 1001 })).toBe(3.5);
	expect(memoryPressure({ proc, cgroups })).toBe(3.5);
	writeFileSync(join(proc, "pressure", "memory"), "garbled\n");
	expect(() => memoryPressure({ proc, cgroups })).toThrow(/cannot read memory pressure/);
});

test("a cgroup's working set leaves out its clean file cache while keeping dirty pages and shmem", () => {
	const group = tempDir();
	expect(workingSet(join(group, "gone"))).toBeUndefined();
	writeFileSync(join(group, "memory.current"), `${4 * GiB}\n`);
	expect(workingSet(group)).toBe(4 * GiB);
	writeFileSync(
		join(group, "memory.stat"),
		`anon ${GiB}\nshmem ${GiB / 2}\nactive_file ${GiB}\ninactive_file ${2 * GiB}\nfile_dirty ${GiB / 2}\nfile_writeback ${GiB / 4}\n`,
	);
	// Clean file cache is 3 GiB - 0.75 GiB = 2.25 GiB, leaving 1.75 GiB charged (anon + shmem + dirty/writeback).
	expect(workingSet(group)).toBe(4 * GiB - (2 * GiB + GiB / 4));
	writeFileSync(join(group, "memory.current"), "max\n");
	expect(() => workingSet(group)).toThrow(/memory usage/);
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

test("Linux memory counts reclaimable cache and bounds container headroom", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(
		join(proc, "meminfo"),
		`MemTotal: ${(64 * GiB) / 1024} kB\nMemFree: 1024 kB\nMemAvailable: ${(24 * GiB) / 1024} kB\n`,
	);
	writeFileSync(join(proc, "self/cgroup"), "0::/container/child\n");
	const container = join(cgroups, "container");
	const child = join(container, "child");
	mkdirSync(child, { recursive: true });
	const limit = "memory.max";
	const usage = "memory.current";
	const cache = "inactive_file";
	writeFileSync(join(child, limit), "max");
	writeFileSync(join(child, usage), String(GiB));
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 64 * GiB, available: 24 * GiB });
	// The child is unlimited, but shares an almost-full 8 GiB parent budget.
	writeFileSync(join(container, limit), String(8 * GiB));
	writeFileSync(join(container, usage), String(8 * GiB - GiB / 4));
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 8 * GiB, available: GiB / 4 });
	// Clean active and inactive file cache inside the budget is reclaimable, while dirty/writeback stays charged.
	writeFileSync(
		join(container, "memory.stat"),
		`active_file ${2 * GiB}\n${cache} ${4 * GiB}\nfile_dirty ${GiB / 2}\nfile_writeback ${GiB / 4}\nshmem ${GiB}\nanon 2\n`,
	);
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 8 * GiB, available: 5 * GiB + GiB / 2 });
	writeFileSync(join(container, "memory.stat"), `${cache} 0\nactive_file 0\n`);
	writeFileSync(join(container, usage), String(9 * GiB));
	expect(linuxMemory({ proc, cgroups }).available).toBe(0);
});

test("a new background scope starts beside a build whose reservation would fill the caller's scope", async () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(join(proc, "meminfo"), `MemTotal: ${(125 * GiB) / 1024} kB\nMemAvailable: ${(101 * GiB) / 1024} kB\n`);
	writeFileSync(join(cgroups, "cgroup.controllers"), "memory\n");
	const manager = "/user.slice/user-1000.slice/user@1000.service";
	const caller = `${manager}/app.slice/agent.scope`;
	writeFileSync(join(proc, "self/cgroup"), `0::${caller}\n`);
	mkdirSync(join(cgroups, caller), { recursive: true });
	writeFileSync(join(cgroups, caller, "memory.max"), String(16 * GiB));
	writeFileSync(join(cgroups, caller, "memory.current"), String(GiB / 8));
	const slice = join(cgroups, manager, "background.slice");
	mkdirSync(slice);
	writeFileSync(join(slice, "memory.high"), String(94 * GiB));
	writeFileSync(join(slice, "memory.current"), String(16 * GiB));

	const scoped = linuxMemory({ proc, cgroups, uid: 1000, show: noSlice });
	const host = testHost(tempDir(), { now: 0, memory: scoped.available });
	const limits = hostLimits(8, scoped.total);
	expect(await atOnce(limits, host, { charge: { cpu: 1, memory: 15 * GiB } })).toBe("started");
	expect(await atOnce(limits, host)).toBe("started");
	expect(scoped).toEqual({ total: 94 * GiB, available: 78 * GiB });
	// A process group stays in the caller's scope and shares its remaining budget.
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 16 * GiB, available: 16 * GiB - GiB / 8 });
});

test("Linux memory counts the background slice's headroom wherever the caller runs", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(join(proc, "meminfo"), `MemTotal: ${(64 * GiB) / 1024} kB\nMemAvailable: ${(24 * GiB) / 1024} kB\n`);
	// A login session, outside the user manager and so outside the slice.
	writeFileSync(join(proc, "self/cgroup"), "0::/user.slice/user-1000.slice/session-3.scope\n");
	writeFileSync(join(cgroups, "cgroup.controllers"), "memory\n");
	const slice = join(cgroups, "user.slice/user-1000.slice/user@1000.service/background.slice");
	mkdirSync(slice, { recursive: true });
	writeFileSync(join(slice, "memory.max"), "max");
	writeFileSync(join(slice, "memory.high"), "max");
	writeFileSync(join(slice, "memory.current"), String(30 * GiB));
	// An uncapped slice leaves the host's answer.
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice })).toEqual({ total: 64 * GiB, available: 24 * GiB });
	// One at its cap queues the next command while the host has room, and bounds its budget.
	writeFileSync(join(slice, "memory.high"), String(32 * GiB));
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice })).toEqual({ total: 32 * GiB, available: 2 * GiB });
	// A command that runs outside the slice, as on the process-group fallback, is not held by it.
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 64 * GiB, available: 24 * GiB });
	// Its clean active and inactive file cache is reclaimable, so it counts as free.
	writeFileSync(join(slice, "memory.stat"), `active_file ${4 * GiB}\ninactive_file ${6 * GiB}\n`);
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice }).available).toBe(12 * GiB);
	writeFileSync(join(slice, "memory.stat"), "active_file 0\ninactive_file 0\n");
	writeFileSync(join(slice, "memory.max"), String(30 * GiB));
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice }).available).toBe(0);
	// Another user's slice, or none yet, is not this caller's.
	expect(linuxMemory({ proc, cgroups, uid: 1001, show: () => shown() })).toEqual({
		total: 64 * GiB,
		available: 24 * GiB,
	});
	// The slice's own memory.high bounds a gate that runs inside the user manager too.
	writeFileSync(join(proc, "self/cgroup"), "0::/user.slice/user-1000.slice/user@1000.service/background.slice\n");
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice }).available).toBe(0);
});

test("Linux memory asks systemd for the background slice's cap while its cgroup is missing", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(join(proc, "meminfo"), `MemTotal: ${(64 * GiB) / 1024} kB\nMemAvailable: ${(24 * GiB) / 1024} kB\n`);
	writeFileSync(join(proc, "self/cgroup"), "0::/user.slice/user-1000.slice/session-3.scope\n");
	writeFileSync(join(cgroups, "cgroup.controllers"), "memory\n");
	const caller = join(cgroups, "user.slice/user-1000.slice/session-3.scope");
	mkdirSync(caller, { recursive: true });
	writeFileSync(join(caller, "memory.max"), String(4 * GiB));
	writeFileSync(join(caller, "memory.current"), String(GiB));
	const manager = join(cgroups, "user.slice/user-1000.slice/user@1000.service");
	mkdirSync(manager, { recursive: true });
	const memory = (show: string) => linuxMemory({ proc, cgroups, uid: 1000, show: () => show });
	// The cap bounds the budget and, with nothing running in the slice, all of its headroom.
	expect(memory(shown("infinity", 30 * GiB))).toEqual({ total: 30 * GiB, available: 24 * GiB });
	expect(memory(shown(8 * GiB, 30 * GiB))).toEqual({ total: 8 * GiB, available: 8 * GiB });
	// An unset slice leaves the host's answer.
	expect(memory(shown())).toEqual({ total: 64 * GiB, available: 24 * GiB });
	// A slice that systemd is removing, its directory left without limit files, is as missing.
	mkdirSync(join(manager, "background.slice"));
	expect(memory(shown(8 * GiB))).toEqual({ total: 8 * GiB, available: 8 * GiB });
	rmSync(join(manager, "background.slice"), { recursive: true });
	// The slice's ancestors still bound it, though its own cgroup is missing.
	writeFileSync(join(manager, "memory.max"), String(16 * GiB));
	writeFileSync(join(manager, "memory.current"), String(4 * GiB));
	expect(memory(shown())).toEqual({ total: 16 * GiB, available: 12 * GiB });
	expect(memory(shown("infinity", 10 * GiB))).toEqual({ total: 10 * GiB, available: 10 * GiB });
	// Only a command that stays in the login session sizes its charge from that session.
	expect(commandMemory(linuxMemory({ proc, cgroups, show: noSlice }).total)).toBe(GiB);
	expect(commandMemory(memory(shown()).total)).toBe(COMMAND_MEMORY);
	// Anything but a byte count or infinity, or a missing property, fails the gate.
	for (const bad of [
		"MemoryMax=infinity\n",
		shown("infinity", "50%"),
		shown("", 1),
		shown("-1", 1),
		"",
		"MemoryHigh=3\n",
	])
		expect(() => memory(bad)).toThrow(/gate cannot read background\.slice's Memory(Max|High)/);
	// The default probe asks only the caller's own user manager.
	expect(() => linuxMemory({ proc, cgroups, uid: (process.getuid?.() ?? 0) + 1 })).toThrow(/own user/);
});

test("Linux memory reads the container cgroup mounted as the root", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(join(proc, "meminfo"), `MemTotal: ${(64 * GiB) / 1024} kB\nMemAvailable: ${(24 * GiB) / 1024} kB\n`);
	writeFileSync(join(cgroups, "memory.max"), String(8 * GiB));
	writeFileSync(join(cgroups, "memory.current"), String(2 * GiB));
	const limited = { total: 8 * GiB, available: 6 * GiB };
	// With a cgroup namespace, the container's own cgroup is `/`.
	writeFileSync(join(proc, "self/cgroup"), "0::/\n");
	expect(linuxMemory({ proc, cgroups })).toEqual(limited);
	// Without one, the host path is absent below the bind-mounted container cgroup.
	writeFileSync(join(proc, "self/cgroup"), "0::/system.slice/docker-abc.scope\n");
	expect(linuxMemory({ proc, cgroups })).toEqual(limited);
	// A cgroup outside the namespace is not mounted, so nothing visible bounds it.
	writeFileSync(join(proc, "self/cgroup"), "0::/../sibling\n");
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 64 * GiB, available: 24 * GiB });
});

test("every caller on this host shares one ledger, whatever its environment or sessions", () => {
	// A home directory shared between machines keeps each host's admissions apart.
	const ledger = `admissions-v${LEDGER_VERSION}`;
	expect(claimDirectory("/home/u", "a", 1, "/tmp", null)).toBe(join("/home/u", ".cache", "quest", ledger, "a"));
	expect(claimDirectory("/home/u", "b")).not.toBe(claimDirectory("/home/u", "a"));
	// So does a PID namespace, such as a sandbox's, whose gates cannot see the others' processes.
	expect(claimDirectory("/home/u", "a", 1, "/tmp", "7")).toBe(join("/home/u", ".cache", "quest", ledger, "a-pid7"));
	// A login session's runtime directory comes and goes; an overridden HOME is still this
	// account. Runtimes may read both once at startup, so each caller is a new process.
	const gate = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
	const script = `const { claimDirectory } = await import(${JSON.stringify(gate)}); console.log(claimDirectory());`;
	const directory = (env: NodeJS.ProcessEnv) =>
		spawnSync(process.execPath, ["-e", script], {
			env: { ...process.env, ...env },
			encoding: "utf8",
		}).stdout.trim();
	const shared = claimDirectory();
	expect(directory({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(shared);
	expect(directory({ XDG_RUNTIME_DIR: undefined })).toBe(shared);
	expect(directory({ HOME: tempDir() })).toBe(shared);
});

// An account missing from the user database has a UID, which Windows lacks.
test.skipIf(process.platform === "win32")("an account without a home shares a private directory by UID", () => {
	const uid = process.getuid!();
	const tmp = tempDir();
	const root = join(tmp, `quest-${uid}`);
	expect(claimDirectory(null, "a", uid, tmp, null)).toBe(join(root, `admissions-v${LEDGER_VERSION}`, "a"));
	expect(statSync(root).mode & 0o777).toBe(0o700);
	expect(claimDirectory(null, "a", uid, tmp, null)).toBe(join(root, `admissions-v${LEDGER_VERSION}`, "a"));
	// Another user may create the name first, writable by them or owned by them.
	chmodSync(root, 0o777);
	expect(() => claimDirectory(null, "a", uid, tmp)).toThrow("only UID");
	chmodSync(root, 0o700);
	expect(() => claimDirectory(null, "a", uid + 1, tmp)).toThrow("only UID");
	// Or point it elsewhere.
	const elsewhere = tempDir();
	symlinkSync(root, join(elsewhere, `quest-${uid}`));
	expect(() => claimDirectory(null, "a", uid, elsewhere)).toThrow("only UID");
});

/** A cancellation the test drives: `stop` asks the command to stop, and `kill` stops it outright. */
function cancellation() {
	const stop = new AbortController();
	const kill = new AbortController();
	return { stop, kill, cancel: { signal: stop.signal, kill: kill.signal } };
}

test("a command runs in place with the given environment and its exact exit status", async () => {
	const script = "process.exit(process.env.QUEST_GATE_ADMITTED === '1' ? 7 : 1)";
	const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
	expect(await direct([process.execPath, "-e", script], env, cancellation().cancel)).toBe(7);
});

test("a nested gate runs at once and keeps the exact exit status", async () => {
	// A gated recipe that calls another one must not wait for admission twice.
	stubEnv("QUEST_GATE_ADMITTED", "1");
	expect(await gate([process.execPath, "-e", "process.exit(23)"])).toBe(23);
});

test.skipIf(process.platform === "win32")("a nested group can change directories with a relative TMPDIR", async () => {
	const scratch = tempDir();
	const cwd = tempDir();
	stubEnv("TMPDIR", relative(process.cwd(), scratch));
	const env: NodeJS.ProcessEnv = { ...process.env, QUEST_GATE_ADMITTED: "1" };
	delete env[GROUP_TREE];
	const command = ["/bin/sh", "-c", 'cd "$1" && shift && exec "$@"', "quest-test", cwd];
	command.push(process.execPath, config, bin, "gate", process.execPath, "-e", "process.exit(23)");
	expect(await group(command, env, cancellation().cancel)).toBe(23);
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

test("a command cancelled before listener registration still stops", async () => {
	const { stop, cancel } = cancellation();
	stop.abort();
	const result = await direct([process.execPath, "-e", "setInterval(() => {}, 1000)"], process.env, cancel);
	expect(result).not.toBe(0);
});

// Windows has no POSIX signals to forward; kill() always terminates there.
test.skipIf(process.platform === "win32")("cancellation forwards the received signal to the command", async () => {
	const { stop, cancel } = cancellation();
	stop.abort("SIGHUP");
	const result = await direct([process.execPath, "-e", "setInterval(() => {}, 1000)"], process.env, cancel);
	expect(result).toBe(128 + constants.signals.SIGHUP);
});

test("a nested gate can own its descendants without admitting them again", () => {
	const dir = tempDir();
	const slice = "/user.slice/user-1000.slice/user@1000.service/app.slice";
	const cgroup = (path: string) => {
		const file = join(dir, path.replaceAll("/", "_"));
		writeFileSync(file, `0::${slice}/${path}\n`);
		return file;
	};
	const unit = "quest-ci-0f18849e-1c60-4b6e-9d2a-7a1c2b3d4e5f.scope";
	const terminal = cgroup("app-terminal-42.scope");
	const ci = cgroup(unit);
	const gated = cgroup("quest-gate-0f18849e-1c60-4b6e-9d2a-7a1c2b3d4e5f.scope");
	// A gate's child cgroup, and one a gate inside it made, stay in the scope.
	const child = cgroup(`${unit}/quest-gate-1a2b/quest-gate-3c4d`);
	expect(questScope(ci)).toEqual({ unit, group: `/sys/fs/cgroup${slice}/${unit}` });
	expect(questScope(gated)?.unit).toBe("quest-gate-0f18849e-1c60-4b6e-9d2a-7a1c2b3d4e5f.scope");
	expect(questScope(child)).toEqual({
		unit,
		group: `/sys/fs/cgroup${slice}/${unit}/quest-gate-1a2b/quest-gate-3c4d`,
	});
	expect(questScope(terminal)).toBeUndefined();
	expect(questScope(cgroup(`${unit}-not`))).toBeUndefined();
	if (process.platform === "win32") return expect(owner({ QUEST_GATE_ADMITTED: "1" }).run).toBe(job);
	// The enclosing owner signals the command too unless it was not one of Quest's.
	expect(owner({ QUEST_GATE_ADMITTED: "1" }, terminal)).toEqual({ run: direct });
	expect(owner({ QUEST_GATE_ADMITTED: "1", QUEST_GATE_GROUP: "1" }, terminal)).toEqual({ run: inside });
	if (process.platform !== "linux") return;
	expect([direct, inside]).not.toContain(owner({ QUEST_GATE_ADMITTED: "1" }, gated).run);
	expect([direct, inside]).not.toContain(owner({ QUEST_GATE_ADMITTED: "1" }, child).run);
	// An unadmitted call runs beside the enclosing scope, not inside it, in a scope the gate names.
	const beside = owner({}, gated);
	expect([direct, inside]).not.toContain(beside.run);
	expect(beside.unit).toMatch(/^quest-gate-[0-9a-f-]+\.scope$/);
	expect(beside.group).toBe(beside.unit);
	// Beside a CI stage, the scope runs in the stage's slice, where others read its tmpfs.
	const stage = owner({}, cgroup("quest-ci-0f18849e-1c60.scope"));
	expect(stage.group).toBe(`background-questci0f18849e1c60.slice/${stage.unit}`);
});

/** Gone, or a zombie its new parent has not reaped yet: either way it runs no code. */
function stopped(pid: number): boolean {
	const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
	return ps.status !== 0 || ps.stdout.trim().startsWith("Z");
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

/** A systemd scope owner with a new unit, as the gate names one. */
const scoped: Owner = (command, env, cancel) => scope(`quest-gate-${randomUUID()}.scope`)(command, env, cancel);

const owners: [string, Owner][] =
	process.platform === "linux"
		? [
				["a systemd scope", scoped],
				["a process group", group],
			]
		: process.platform === "win32"
			? []
			: [["a process group", group]];

describe.each(process.platform === "win32" ? [["a Job Object", job] as const] : owners)(
	"automatic cancellation using %s",
	(_name, run) => {
		for (const cause of ["deadline", "parent exit"] as const) {
			test(`stops a descendant that outlives the wrapper on ${cause}`, async () => {
				const dir = tempDir();
				const ready = join(dir, "pid");
				const exiting = join(dir, "exiting");
				const leaf = join(dir, "leaf.js");
				// Bun can miss directory events while starting a watcher, so POSIX hosts report through pipes.
				// Windows has no FIFOs, so its leaf renames a file into place for the watcher to read whole.
				const posix = process.platform !== "win32";
				const started = posix ? pipeReceipt(ready) : created(ready).then(() => readFileSync(ready, "utf8"));
				const exited = posix ? pipeReceipt(exiting) : undefined;
				const report = posix
					? `fs.writeFileSync(${quote(ready)}, String(process.pid));`
					: `fs.writeFileSync(${quote(`${ready}.tmp`)}, String(process.pid));
					fs.renameSync(${quote(`${ready}.tmp`)}, ${quote(ready)});`;
				writeFileSync(
					leaf,
					`process.on("SIGTERM", () => {});
					const fs = require("node:fs");
					${report}
					setInterval(() => {}, 1000);`,
				);
				const wrapper = join(dir, "wrapper.js");
				writeFileSync(
					wrapper,
					`process.on("SIGTERM", () => {
						require("node:fs").writeFileSync(${quote(exiting)}, "");
						process.exit(0);
					});
					require("node:child_process").spawn(process.execPath, [${quote(leaf)}], { stdio: "inherit" });`,
				);
				const cancel = interrupts();
				let parentAlive = true;
				vi.useFakeTimers();
				const lifetime = gateLifetime(cancel, { alive: () => parentAlive, close() {} });
				let result: Promise<number> | undefined;
				try {
					lifetime.start(cause === "deadline" ? 1_000 : undefined);
					result = run([process.execPath, wrapper], process.env, cancel);
					const pid = Number(await started);
					parentAlive = cause !== "parent exit";
					vi.advanceTimersByTime(1_000);
					expect(cancel.signal.aborted).toBe(true);
					expect(cancel.signal.reason === EXPIRED).toBe(cause === "deadline");
					if (exited) {
						await exited;
						expect(stopped(pid)).toBe(false);
					}
					vi.advanceTimersByTime(2_000);
					await result;
					vi.useRealTimers();
					// A process group's SIGKILL takes effect once the kernel next runs the descendant.
					if (process.platform === "win32") expect(running(pid)).toBe(false);
					else await until(() => stopped(pid));
				} finally {
					cancel.force();
					await result;
					lifetime.close();
					cancel.close();
					vi.useRealTimers();
				}
			});
		}
	},
);

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
// Bun reads the checkout's config only from its working directory, which Just changes.
const config = `--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`;
const quote = (word: string) => JSON.stringify(word);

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

describe.each(owners)("an owner using %s", (_name, run) => {
	test("keeps the exact exit status and stops descendants left behind", async () => {
		const { command, pid } = descendant(tempDir(), "exit 7");
		expect(await run(command, process.env, cancellation().cancel)).toBe(7);
		await until(() => stopped(pid()));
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
			await until(() => stopped(pid));
		});

	test("lets a cancelled phase finish its cleanup after its wrappers exit", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const { stop, cancel } = cancellation();
		const result = run(phase(dir, leaf.script), process.env, cancel);
		await leaf.ready;
		stop.abort("SIGTERM");
		expect(await result).toBe(128 + constants.signals.SIGTERM);
		expect(existsSync(leaf.done)).toBe(true);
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
	const gate = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
	const interrupt = fileURLToPath(new URL("../src/sys/interrupt.ts", import.meta.url));
	writeFileSync(
		script,
		`import { writeFileSync, writeSync } from "node:fs";
		import { group } from ${JSON.stringify(gate)};
		import { cancelled, interrupts } from ${JSON.stringify(interrupt)};
		const cancel = interrupts();
		let handled = 0;
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"])
			process.on(name, () => writeSync(1, ++handled + "\\n"));
		writeFileSync(${JSON.stringify(pid)}, String(process.pid));
		const status = await group(${JSON.stringify(command)}, process.env, cancel);
		cancel.close();
		process.exit(cancel.signal.aborted ? cancelled(cancel.signal) : status);`,
	);
	const env = { ...process.env };
	delete env.QUEST_GATE_ADMITTED;
	delete env.QUEST_GATE_GROUP;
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

describe.skipIf(process.platform === "win32")("an outermost gate owning a process group under Just", () => {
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

	test("lets the command finish its cleanup after a SIGTERM to Just's process group", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		await leaf.ready;
		run.group("SIGTERM");
		await run.exited;
		expect(leaf.log()).toEqual(["SIGTERM"]);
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

describe.if(process.platform === "linux")("a systemd scope", () => {
	test("also stops a descendant that left its process group", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		expect(await scoped(command, process.env, cancellation().cancel)).toBe(3);
		await until(() => stopped(pid()));
	});

	test("reports its CPU use once it ends", async () => {
		const unit = `quest-gate-${randomUUID()}.scope`;
		const done = join(tempDir(), "done");
		const spin = ["/bin/sh", "-c", `while [ ! -e ${quote(done)} ]; do :; done`];
		const owned = scope(unit);
		const result = owned(spin, process.env, cancellation().cancel);
		let seen = 0;
		await until(() => {
			const group = scopeGroup(unit);
			seen = (group === undefined ? null : cgroupUsage(group)) ?? 0;
			return seen > 0;
		});
		writeFileSync(done, "");
		expect(await result).toBe(0);
		expect(owned.cpu()).toBeGreaterThanOrEqual(Math.floor(seen / 1000));
	});

	test.if(cpuDelegated())(
		"shares CPU per scope, and weighs a CI stage's slice by its running gate scopes",
		async () => {
			const dir = tempDir();
			const read = (file: string) => readFileSync(file, "utf8").trim();
			const stage = `quest-ci-${randomUUID()}.scope`;
			const slice = ciSlice(stage)!;
			let stageGroup = "";
			const stageRun = measuredRun(
				stage,
				process.cwd(),
				["/bin/sh", "-c", `while [ ! -e ${quote(join(dir, "stage"))} ]; do sleep 0.02; done`],
				{ cancel: cancellation().cancel, within: null, slice, entered: (group) => (stageGroup = group) },
			);
			try {
				await until(() => stageGroup !== "");
				const sliceGroup = join(stageGroup, "..");
				const gates = [0, 1].map((i) => {
					const unit = `quest-gate-${randomUUID()}.scope`;
					const started = join(dir, `started${i}`);
					const run = bound(unit, stage)(
						[
							"/bin/sh",
							"-c",
							`: > ${quote(started)}; while [ ! -e ${quote(join(dir, "gates"))} ]; do sleep 0.02; done`,
						],
						process.env,
						cancellation().cancel,
					);
					return { unit, started, run };
				});
				try {
					await until(() => gates.every(({ started }) => existsSync(started)));
					// Fair sharing needs `cpu` in each parent: the stage's slice and the background slice above it.
					for (const parent of [sliceGroup, join(sliceGroup, "..")])
						expect(read(join(parent, "cgroup.subtree_control")).split(" ")).toContain("cpu");
					expect(read(join(sliceGroup, gates[0]!.unit, "cpu.weight"))).toBe("100");
					// Gates reweigh the slice without waiting for systemd.
					await until(() => read(join(sliceGroup, "cpu.weight")) === "200");
				} finally {
					writeFileSync(join(dir, "gates"), "");
					// The test's directory goes once it ends, which would leave the scopes waiting.
					await Promise.allSettled(gates.map(({ run }) => run));
				}
				expect(await Promise.all(gates.map(({ run }) => run))).toEqual([0, 0]);
				await until(() => read(join(sliceGroup, "cpu.weight")) === "100");
			} finally {
				writeFileSync(join(dir, "stage"), "");
				await Promise.allSettled([stageRun]);
				// As `quest ci run` does once the stage ends.
				spawnSync("systemctl", ["--user", "stop", "--no-block", slice]);
				spawnSync("systemctl", ["--user", "revert", "--no-reload", slice]);
			}
			expect((await stageRun).status).toBe(0);
		},
	);

	test("keeps a successful command's exit status when its CPU cannot be read", async () => {
		const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const result = await measuredRun(`quest-gate-${randomUUID()}.scope`, process.cwd(), ["/bin/sh", "-c", "exit 0"], {
				cancel: cancellation().cancel,
				within: null,
				usage: () => {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
				},
			});
			expect(result).toEqual({ status: 0, cpu: null });
			expect(warn.mock.calls.map(([text]) => String(text)).join("")).toMatch(/cannot read the CPU .* used: .*EACCES/);
		} finally {
			warn.mockRestore();
		}
	});

	/**
	 * Run through a `systemd-run` that never starts the scope, as a stuck user manager leaves it,
	 * and a `systemctl` that records its arguments and, when `cancels`, ends that `systemd-run` as
	 * cancelling its start job does; otherwise it hangs, as against a manager too stuck to answer.
	 */
	async function neverStarted(cancels: boolean, interrupt: boolean) {
		const dir = tempDir();
		const bin = join(dir, "bin");
		const pid = join(dir, "pid");
		const args = join(dir, "args");
		mkdirSync(bin);
		// The test polls for these files, so each appears only once written whole.
		const write = (file: string, words: string) =>
			`echo ${words} > ${quote(`${file}.tmp`)} && mv ${quote(`${file}.tmp`)} ${quote(file)}`;
		writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\n${write(pid, "$$")}\nexec sleep 1000\n`);
		writeFileSync(
			join(bin, "systemctl"),
			`#!/bin/sh\n${write(join(dir, "cancel"), "$$")}\n${write(args, '"$@"')}\n${cancels ? `kill "$(cat ${quote(pid)})"` : "exec sleep 1000"}\n`,
		);
		chmodSync(join(bin, "systemd-run"), 0o755);
		chmodSync(join(bin, "systemctl"), 0o755);
		const unit = `quest-gate-${randomUUID()}.scope`;
		const { stop, cancel } = cancellation();
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		vi.useFakeTimers();
		try {
			let settled = false;
			const result = measuredRun(unit, process.cwd(), ["/bin/sh", "-c", "exit 0"], {
				cancel,
				within: null,
				env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
			}).then(
				(measured) => measured,
				(error: Error) => error,
			);
			void result.then(() => (settled = true));
			while (!existsSync(pid)) await tick();
			if (interrupt) stop.abort("SIGINT");
			if (!(interrupt && cancels)) {
				vi.advanceTimersByTime(START_LIMIT - 1);
				for (let i = 0; i < 100; i++) await tick();
				expect(settled).toBe(false);
				vi.advanceTimersByTime(1);
			}
			const outcome = await result;
			while (!existsSync(args)) await tick();
			const launcher = Number(readFileSync(pid, "utf8"));
			return {
				unit,
				outcome,
				args: readFileSync(args, "utf8").trim(),
				launcherAlive: ownerAlive({ host: hostname(), pid: launcher }),
			};
		} finally {
			vi.useRealTimers();
			for (const left of [pid, join(dir, "cancel")])
				try {
					process.kill(Number(readFileSync(left, "utf8")), "SIGKILL");
				} catch {
					// Never started, or already gone.
				}
		}
	}

	test("fails a run whose scope never starts, cancelling its start job without waiting on it", async () => {
		const { unit, outcome, args, launcherAlive } = await neverStarted(false, false);
		expect(outcome).toEqual(
			new Error(`the systemd user manager did not start ${unit} within 60 seconds; see \`systemctl --user list-jobs\``),
		);
		expect(args).toBe(`--user stop --no-block ${unit}`);
		// Killing it would free its PID for the queued start job to adopt.
		expect(launcherAlive).toBe(true);
	});

	test("an interrupt before the scope starts cancels its start job", async () => {
		const { unit, outcome, args } = await neverStarted(true, true);
		expect(args).toBe(`--user stop --no-block ${unit}`);
		expect(outcome).toEqual({ status: 130, cpu: null });
	});

	test("an interrupted run whose start job cannot be cancelled ends at the start limit", async () => {
		const { outcome, launcherAlive } = await neverStarted(false, true);
		expect(outcome).toEqual({ status: 130, cpu: null });
		expect(launcherAlive).toBe(true);
	});

	test("reads a short command's CPU however soon systemd removes its scope", async () => {
		// systemd removes an empty scope's cgroup as its command exits, sometimes before the gate sees the exit.
		const owned = scope(`quest-gate-${randomUUID()}.scope`);
		expect(await owned(["/bin/sh", "-c", "exit 4"], process.env, cancellation().cancel)).toBe(4);
		expect(owned.cpu()).not.toBeNull();
	});
});

/**
 * Run a Bun script that picks the gate's owner in a scope started by `launch`, outside any admitted
 * command, and reports which one it picked; with `run`, it also runs a command through that owner
 * that leaves a descendant behind and reports what became of it.
 */
async function insideScope(launch: (command: string[], env: NodeJS.ProcessEnv) => Promise<number>, run: boolean) {
	const dir = tempDir();
	const script = join(dir, "inside.ts");
	const result = join(dir, "result.json");
	const removal = fileURLToPath(new URL("./scope-removal.ts", import.meta.url));
	const gate = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
	writeFileSync(
		script,
		`import { spawnSync } from "node:child_process";
		import { existsSync, readFileSync, writeFileSync } from "node:fs";
		import { waitForScopeRemoval } from ${JSON.stringify(removal)};
		import { direct, group, inside, job, owner } from ${JSON.stringify(gate)};
		const dir = ${JSON.stringify(dir)};
		const { run: own, unit } = owner(process.env);
		const kind = unit ? "scope" : new Map([[direct, "direct"], [group, "group"], [inside, "inside"], [job, "job"]]).get(own);
		let report = { kind };
		if (${run}) {
			const never = new AbortController().signal;
			const command = "cat /proc/self/cgroup > " + dir + "/cgroup; systemctl --user show --property=BindsTo --value " + unit + " > " + dir + "/binds; sleep 1000 & echo $! > " + dir + "/pid; exit 7";
			const status = await own(["/bin/sh", "-c", command], process.env, { signal: never, kill: never });
			const path = readFileSync(dir + "/cgroup", "utf8").trim().slice(3);
			const pid = readFileSync(dir + "/pid", "utf8").trim();
			const ps = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" });
			const stopped = ps.status !== 0 || ps.stdout.trim().startsWith("Z");
			const binds = readFileSync(dir + "/binds", "utf8").trim();
			if (!unit || !path.endsWith("/" + unit)) throw Error("Command did not run in the expected scope: " + path);
			const cgroup = "/sys/fs/cgroup" + path;
			if (stopped) await waitForScopeRemoval(cgroup);
			report = { kind, status, path, binds, stopped, removed: !existsSync(cgroup) };
		}
		writeFileSync(${JSON.stringify(result)}, JSON.stringify(report));`,
	);
	const env = { ...process.env };
	delete env.QUEST_GATE_ADMITTED;
	expect(await launch([process.execPath, script], env)).toBe(0);
	return JSON.parse(readFileSync(result, "utf8"));
}

test.if(process.platform === "linux")("waits for the exact scope path to disappear", async () => {
	const dir = tempDir();
	const scopePath = join(dir, "target.scope");
	await waitForScopeRemoval(scopePath);
	mkdirSync(scopePath);
	const removed = waitForScopeRemoval(scopePath);
	let settled = false;
	void removed.then(() => (settled = true));
	try {
		await Promise.resolve();
		expect(settled).toBe(false);
	} finally {
		rmSync(scopePath, { recursive: true });
	}
	await removed;
	expect(existsSync(scopePath)).toBe(false);
});

describe.if(process.platform === "linux")("a gate inside a Quest scope", () => {
	test("runs its command in a background scope beside the enclosing one", async () => {
		const { cancel, kill } = cancellation();
		const result = insideScope((command, env) => scoped(command, env, cancel), true);
		onTestEnd(async () => {
			kill.abort();
			await result.catch(() => {});
		});
		const report = await result;
		expect(report).toMatchObject({ kind: "scope", status: 7, stopped: true, removed: true });
		// Bound to the enclosing scope, a gate's scope here, so that scope's owner stops it too.
		expect(report.binds).toMatch(/^quest-gate-[0-9a-f-]+\.scope$/);
		// A sibling, so only the gated command yields the CPU, not the rest of the enclosing scope.
		expect(report.path).toMatch(/\/background\.slice\/quest-gate-[0-9a-f-]+\.scope$/);
	});

	test("is stopped when the enclosing scope's owner kills it", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const pid = join(dir, "pid");
		// Ignoring SIGTERM, it outlives the forwarded signal, so only the bound scope's stop ends it.
		const command = ["/bin/sh", "-c", `trap '' TERM; sleep 1000 & echo $! > ${quote(pid)}; : > ${quote(ready)}; wait`];
		const started = pipeReceipt(ready);
		const { stop, kill, cancel } = cancellation();
		const result = scoped(nestedGate(dir, command), outside(), cancel);
		await started;
		stop.abort("SIGTERM");
		kill.abort();
		await result;
		// The enclosing run resolves only once the bound scope is empty too.
		expect(stopped(Number(readFileSync(pid, "utf8")))).toBe(true);
	});

	/**
	 * A Bun script that runs `command` through the owner a gate picks, outside any admitted command,
	 * and exits with its status. It follows its own signals as the gate does, unless `abort` names a
	 * file whose creation makes it cancel the run itself, without a signal.
	 */
	function nestedGate(dir: string, command: string[], abort?: string): string[] {
		const script = join(dir, "nested.ts");
		const gate = fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url));
		const interrupt = fileURLToPath(new URL("../src/sys/interrupt.ts", import.meta.url));
		writeFileSync(
			script,
			`import { existsSync } from "node:fs";
			import { direct, inside, owner } from ${JSON.stringify(gate)};
			import { cancelled, interrupts } from ${JSON.stringify(interrupt)};
			const { run: own } = owner(process.env);
			if (own === direct || own === inside) process.exit(90);
			const signals = interrupts();
			const stop = new AbortController();
			const abort = ${JSON.stringify(abort ?? null)};
			const cancel = abort ? { signal: stop.signal, kill: new AbortController().signal } : signals;
			if (abort) {
				const poll = setInterval(() => {
					if (!existsSync(abort)) return;
					clearInterval(poll);
					stop.abort(new Error("cancelled by its caller"));
				}, 25);
			}
			const status = await own(${JSON.stringify(command)}, process.env, cancel);
			signals.close();
			process.exit(cancel.signal.aborted ? cancelled(cancel.signal) : status);`,
		);
		return [process.execPath, script];
	}

	const outside = () => {
		const env = { ...process.env };
		delete env.QUEST_GATE_ADMITTED;
		return env;
	};

	test("lets a phase finish its cleanup once the enclosing scope signals it", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const { stop, cancel } = cancellation();
		const result = scoped(nestedGate(dir, phase(dir, leaf.script)), outside(), cancel);
		await leaf.ready;
		stop.abort("SIGTERM");
		expect(await result).toBe(128 + constants.signals.SIGTERM);
		// Delivered once, by the enclosing scope, and the nested gate did not kill the leaf once Just exited.
		expect(leaf.log()).toEqual(["SIGTERM"]);
		expect(existsSync(leaf.done)).toBe(true);
	});

	test("cancelled by its caller, signals every process in its scope", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const abort = join(dir, "abort");
		// The shell waits on the leaf in the background, so only a signal to the whole cgroup reaches it.
		const command = ["/bin/sh", "-c", `${quote(process.execPath)} ${quote(leaf.script)} & wait`];
		const result = scoped(nestedGate(dir, command, abort), outside(), cancellation().cancel);
		await leaf.ready;
		writeFileSync(abort, "");
		expect(await result).toBe(128 + constants.signals.SIGTERM);
		expect(leaf.log()).toEqual(["SIGTERM"]);
		expect(existsSync(leaf.done)).toBe(true);
	});
});

/** Whether a process is still running, on any platform. */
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
		expect(ownerAlive(identity)).toBe(false);
	});

	test("surfaces any other read error", () => {
		racing.read = { path: `/proc/${pid}/stat`, code: "EACCES" };
		expect(() => processStart(pid)).toThrow("EACCES");
		expect(() => ownerAlive(identity)).toThrow("EACCES");
	});
});

// A nested Linux gate runs its command through this stub to read the command's peak RSS.
test.if(process.platform === "linux")("the peak stub restores the caller's environment", () => {
	const script =
		"process.exit(process.env.BUN_BE_BUN === process.env.EXPECTED && !('QUEST_GATE_JOB' in process.env) ? 7 : 1)";
	const env: NodeJS.ProcessEnv = { ...process.env, EXPECTED: "keep" };
	delete env.BUN_BE_BUN;
	const status = (caller: NodeJS.ProcessEnv) => {
		const [[file, ...args], stub] = withPeak([process.execPath, "-e", script], caller);
		return spawnSync(file, args, { env: stub, stdio: ["ignore", "inherit", "inherit", "pipe"] }).status;
	};
	expect(status({ ...env, BUN_BE_BUN: "keep" })).toBe(7);
	const { EXPECTED: _, ...unset } = env;
	expect(status(unset)).toBe(7);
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
		// Compared with `direct`, since Bun's process.argv for a script passed with -e differs on Windows.
		const dir = tempDir();
		const args = ["a b", 'say "hi"', "back\\slash\\", ""];
		const script = "require('node:fs').writeFileSync(process.env.OUT, JSON.stringify(process.argv.slice(1)))";
		const argv = async (owner: Owner, out: string) => {
			const env = { ...process.env, OUT: join(dir, out) };
			expect(await owner([process.execPath, "-e", script, ...args], env, cancellation().cancel)).toBe(0);
			return JSON.parse(readFileSync(env.OUT, "utf8"));
		};
		const expected = await argv(direct, "direct");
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

describe.if(process.platform === "win32")("a job object", () => {
	test("is the gate's owner outside an admitted command", () => {
		expect(owner({})).toEqual({ run: job });
	});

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

	test("a deadline stops the command and a detached descendant, reporting what the job used", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const { command, pid } = detached(
			dir,
			`require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000);`,
		);
		const signal = new AbortController();
		const reports: unknown[] = [];
		const cancel = { signal: signal.signal, kill: new AbortController().signal };
		const result = job(command, process.env, cancel, (metrics) => reports.push(metrics));
		await created(ready);
		signal.abort(EXPIRED);
		expect(await result).toBe(143);
		expect(reports).toEqual([expect.objectContaining({ cpuMs: expect.any(Number), peakMemBytes: expect.any(Number) })]);
		await until(() => !running(pid()));
	});
});

describe.skipIf(process.platform === "win32")("a process group", () => {
	test("delivers SIGINT once to a command under a nested gate", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const count = join(dir, "count");
		const child = join(dir, "child.js");
		writeFileSync(
			child,
			`const { writeFileSync } = require("node:fs");
			let interrupts = 0;
			process.on("SIGINT", () => interrupts++);
			writeFileSync(${JSON.stringify(ready)}, "");
			setTimeout(() => writeFileSync(${JSON.stringify(count)}, String(interrupts)), 1000);`,
		);
		const { stop, cancel } = cancellation();
		const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
		const result = group([process.execPath, bin, "gate", process.execPath, child], env, cancel);
		await started;
		stop.abort("SIGINT");
		expect(await result).toBe(128 + constants.signals.SIGINT);
		expect(readFileSync(count, "utf8")).toBe("1");
	});

	test("leaves a descendant that started its own session", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		expect(await group(command, process.env, cancellation().cancel)).toBe(3);
		try {
			expect(stopped(pid())).toBe(false);
		} finally {
			process.kill(pid(), "SIGKILL");
		}
	});
});

test("a cancellation without a signal's name always passes, even on Windows", () => {
	expect(forwards(AbortSignal.abort())).toBe(true);
	expect(forwards(AbortSignal.abort(), true)).toBe(true);
});

test.skipIf(process.platform === "win32")("a signal is left to reach the child wherever it already did", () => {
	// Signals that may be sent to Quest alone pass.
	expect(forwards(AbortSignal.abort("SIGHUP"), false)).toBe(true);
	expect(forwards(AbortSignal.abort("SIGTERM"), false)).toBe(true);
	// The group owner, and a Quest scope's owner, deliver each to everything they hold.
	for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) expect(forwards(AbortSignal.abort(name), true)).toBe(false);
	stubEnv("QUEST_GATE_GROUP", "1");
	expect(forwards(AbortSignal.abort("SIGTERM"))).toBe(false);
	// pid (comm with spaces) state ppid pgrp session tty_nr tpgid ...
	expect(foregroundStat("42 (a ) b) S 1 42 42 34816 42 4194560")).toBe(true);
	expect(foregroundStat("42 (a ) b) S 1 42 42 34816 77 4194560")).toBe(false);
	// No controlling terminal.
	expect(foregroundStat("42 (quest) S 1 42 42 0 -1 4194560")).toBe(false);
	expect(statProcess("42 (a ) b) S 1 7 42 34816 42 4194560")).toEqual({ name: "a ) b", group: "7" });
});

test("a group probe treats macOS EPERM as stopped only once ps shows no live member", () => {
	const failing = (code: string) => () => {
		throw Object.assign(new Error(code), { code });
	};
	const probe = (platform: NodeJS.Platform, code: string, members?: string): GroupProbe => ({
		platform,
		kill: failing(code),
		members: () => members,
	});
	const alive: GroupProbe = { platform: "darwin", kill: () => {}, members: () => undefined };
	expect(signalGroup(42, 0, alive)).toBe(true);
	expect(signalGroup(42, 0, probe("darwin", "ESRCH"))).toBe(false);
	// Exiting (E) and zombie (Z) members, beside a live member of another group.
	expect(signalGroup(42, 0, probe("darwin", "EPERM", "  42 Es\n42 Z+\n 420 S\n"))).toBe(false);
	expect(signalGroup(42, "SIGKILL", probe("darwin", "EPERM", "42 Z\n"))).toBe(false);
	expect(() => signalGroup(42, 0, probe("darwin", "EPERM", "42 Z\n42 Ss\n"))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("darwin", "EPERM"))).toThrow("EPERM"); // ps failed
	expect(() => signalGroup(42, 0, probe("linux", "EPERM", ""))).toThrow("EPERM");
	expect(() => signalGroup(42, 0, probe("darwin", "EINVAL", ""))).toThrow("EINVAL");
});

test.if(process.platform === "linux")("a terminal Ctrl-C reaches the gated command once", async () => {
	const child = join(tempDir(), "child.js");
	writeFileSync(
		child,
		`let interrupts = 0;
		process.on("SIGINT", () => interrupts++);
		console.log("ready");
		setTimeout(() => console.log("interrupts=" + interrupts), 1000);`,
	);
	const result = await onTerminal([process.execPath, bin, "gate", process.execPath, child], "\x03", {
		...process.env,
		QUEST_GATE_ADMITTED: "1",
	});
	expect(result.output).toContain("interrupts=1");
	expect(result.code).toBe(128 + constants.signals.SIGINT);
});

// Ctrl-C reaches the wrapper and one descendant in the terminal's foreground group. The gate interrupts a descendant in
// its own session itself, and kills one that ignores SIGINT, as a shell's `&` job does, once its grace ends. The wrapper
// exits at once on the same Ctrl-C, which the gate may see before its own SIGINT handler runs.
test.if(process.platform === "linux")("a foreground nested gate interrupts each descendant once", async () => {
	const dir = tempDir();
	const wrapper = join(dir, "wrapper.js");
	const leaf = join(dir, "leaf.js");
	writeFileSync(
		wrapper,
		`process.on('SIGINT', () => process.exit(0));
		const { spawn } = require('node:child_process');
		let up = 0;
		for (const [name, detached] of [['foreground', false], ['detached', true], ['stubborn', false]])
			spawn(process.execPath, [${quote(leaf)}, name], { detached, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
				.on('message', () => ++up === 3 && console.log('ready'));`,
	);
	writeFileSync(
		leaf,
		`const name = process.argv[2];
		let signals = 0;
		process.on('SIGINT', () => {
			if (name !== 'stubborn' && ++signals === 1)
				setTimeout(() => { console.log(name + '=' + signals); process.exit(0); }, 200);
		});
		process.send('up', () => process.disconnect());
		setInterval(() => {}, 1000);`,
	);
	const unit = `quest-gate-${randomUUID()}.scope`;
	const command = [
		"systemd-run",
		"--user",
		"--scope",
		"--quiet",
		"--collect",
		`--unit=${unit}`,
		"--",
		process.execPath,
		config,
		bin,
		"gate",
		process.execPath,
		wrapper,
	];
	const env: NodeJS.ProcessEnv = { ...process.env, QUEST_GATE_ADMITTED: "1" };
	delete env[GROUP_TREE];
	const result = await onTerminal(command, "\x03", env);
	expect(result.output).toContain("foreground=1");
	expect(result.output).toContain("detached=1");
	expect(result.code).toBe(128 + constants.signals.SIGINT);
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

test("gate consumes only its own metrics-out option", () => {
	expect(argumentBoundary(["gate", "--metrics-out", "/metrics", "ls", "--metrics-out", "inner"])).toEqual([
		"gate",
		"--metrics-out",
		"/metrics",
		"--",
		"ls",
		"--metrics-out",
		"inner",
	]);
	expect(argumentBoundary(["gate", "--metrics-out=/metrics", "--", "ls"])).toEqual([
		"gate",
		"--metrics-out=/metrics",
		"--",
		"ls",
	]);
});

test("global options after gate keep working", async () => {
	expect(run("gate", "--version").stdout).toMatch(/^quest /);
	stubEnv("QUEST_GATE_ADMITTED", "1");
	const out = { stdout: () => {}, stderr: () => {} };
	expect(await main(["gate", "--root", ".", process.execPath, "-e", "process.exit(5)"], out)).toBe(5);
});

test("gate has command help and requires an executable", () => {
	expect(run("gate", "--help").stdout).toContain("Arguments forwarded verbatim");
	expect(run("gate").code).toBe(2);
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
	expect(run("gate", "--timeout=0s", "echo").code).toBe(2);
	stubEnv("QUEST_GATE_ADMITTED", "1");
	expect(await gate([process.execPath, "-e", "process.exit(124)"])).toBe(124);
	expect(await gate([process.execPath, "-e", "setInterval(() => {}, 1000)"], { timeout: 20 })).toBe(124);
});

test("gate rejects unknown options before the executable and forwards flags after it", () => {
	const result = run("gate", "--host", process.execPath, "-e", "process.exit(0)");
	expect(result.code).toBe(2);
	expect(result.stderr).toContain("unknown option '--host'");
	expect(argumentBoundary(["gate", "--unknown", "ls"])).toEqual(["gate", "--unknown", "ls"]);
	expect(argumentBoundary(["gate", "--", "-command"])).toEqual(["gate", "--", "-command"]);
});

test.skipIf(process.platform === "win32")(
	"the deadline starts at admission rather than when the gate enters the queue",
	async () => {
		stubEnv("QUEST_GATE_ADMITTED", undefined);
		stubEnv("QUEST_GATE_PRIORITY", undefined);
		const ready = join(tempDir(), "ready");
		let waited = false;
		const host: Host = {
			...fileHost(tempDir()),
			memory: () => (waited ? Infinity : 0),
			idleFloor: true,
			cpuPressure: () => null,
			pressure: () => 0,
		};
		const sleep = host.sleep;
		host.sleep = async (ms, signal) => {
			if (waited) return sleep(ms, signal);
			vi.advanceTimersByTime(10_000);
			signal.throwIfAborted();
			waited = true;
		};
		const started = pipeReceipt(ready);
		const child = `require("node:fs").writeFileSync(${quote(ready)}, ""); setInterval(() => {}, 1000);`;
		vi.useFakeTimers();
		try {
			const result = gate([process.execPath, "-e", child], { host, timeout: 2_000 });
			await started;
			expect(waited).toBe(true);
			vi.advanceTimersByTime(4_000);
			expect(await result).toBe(124);
		} finally {
			vi.useRealTimers();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"in an agent session, an outermost run logs its command, wait, run, and CPU for the session's record",
	async () => {
		const state = tempDir();
		stubEnv("QUEST_GATE_ADMITTED", undefined);
		stubEnv("QUEST_GATE_PRIORITY", undefined);
		stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
		stubEnv("XDG_STATE_HOME", state);
		const scoped = owner(process.env).unit !== undefined;
		const spin = ["/bin/sh", "-c", "i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done"];
		const before = Date.now();
		expect(
			await gate(spin, {
				host: unlimitedHost(),
			}),
		).toBe(0);
		const [line, ...rest] = readWaits(before, { XDG_STATE_HOME: state });
		expect(rest).toEqual([]);
		expect(line).toMatchObject({
			kind: "gate",
			// Its shell script runs no program but the shell's own builtins.
			command: "?",
			sessions: [{ harness: "claude", session: "s1" }],
			directory: process.cwd(),
		});
		if (line?.kind !== "gate") throw new Error("expected a gate line");
		const times = [before, Date.parse(line.start), Date.parse(line.admitted!), Date.parse(line.end)];
		expect(times).toEqual([...times].sort((a, b) => a - b));
		// Only a systemd scope counts its command's CPU.
		if (scoped) expect(line.cpu).toBeGreaterThan(0);
		else expect(line.cpu).toBeNull();
	},
);

/** Isolate both the recording location and consent from the developer's configuration. */
function hostMetricsConfig(enabled: boolean) {
	const home = tempDir();
	mkdirSync(join(home, "quest"));
	writeFileSync(join(home, "quest", "config.json"), JSON.stringify({ telemetry: { hostMetrics: enabled } }));
	stubEnv("XDG_CONFIG_HOME", home);
	stubEnv("XDG_STATE_HOME", home);
	stubEnv("CLAUDE_CODE_SESSION_ID", undefined);
	stubEnv("CODEX_THREAD_ID", undefined);
	stubEnv("CI", undefined);
	stubEnv("GITHUB_ACTIONS", undefined);
	stubEnv("GITHUB_EVENT_NAME", undefined);
	stubEnv("QUEST_LAND_BASE", undefined);
	stubEnv("QUEST_GATE_CONTEXT", undefined);
	stubEnv("QUEST_GATE_ADMITTED", undefined);
	stubEnv("QUEST_GATE_PRIORITY", undefined);
	stubEnv("QUEST_RUN_TASK", undefined);
	stubEnv("QUEST_CRATE", undefined);
	return { home, logs: join(home, "quest", "host-runs") };
}

test.each([true, false])(
	"gate logs continuous admission intervals in both logs, interrupted=%s",
	async (interrupted) => {
		const { logs } = hostMetricsConfig(true);
		stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
		const state = { now: 0, memory: 0 };
		const host = testHost(tempDir(), state);
		host.publish(host.ledger(), [{ id: "build", at: 0, ...me, ...unit, cpu: hostLimits().cpu }]);
		host.sleep = async (ms, signal) => {
			// On Windows hold() also sleeps here, until the command exits.
			if (ms !== POLL_MS)
				return new Promise<void>((_, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
				);
			if (state.now === 0) {
				state.now = 10;
				release(host, "build");
				return;
			}
			state.now = 30;
			if (interrupted) throw new Error("interrupted");
			state.memory = Infinity;
		};
		// The first attempt to publish the admission loses a race after the last poll.
		const publish = host.publish;
		host.publish = (base, entries) => {
			if (state.now === 30) {
				state.now += 7;
				return false;
			}
			return publish(base, entries);
		};
		const result = gate([process.execPath, "-e", "process.exit(0)"], {
			host,
			runs: fileRuns(tempDir()),
		});
		if (interrupted) await expect(result).rejects.toThrow("interrupted");
		else expect(await result).toBe(0);
		const waited = { load: 0, queue: 10, memory: interrupted ? 20 : 27 };
		expect(readWaits(0)).toMatchObject([{ kind: "gate", waited }]);
		expect(JSON.parse(readFileSync(join(logs, readdirSync(logs)[0]!), "utf8"))).toMatchObject({
			waitReason: "queue",
			waited,
		});
	},
);

test.skipIf(process.platform === "win32")("Nix gate logs use the shell's executables and directory", async () => {
	const { home, logs } = hostMetricsConfig(true);
	stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
	const shell = join(home, "shell");
	mkdirSync(shell);
	const executable = (path: string, code: string) => writeFileSync(path, `#!/bin/sh\n${code}\n`, { mode: 0o755 });
	executable(join(shell, "lake"), `[ "$2" = 'secret *' ] || exit 9`);
	executable(join(shell, "true"), "exit 0");
	symlinkSync("/bin/sh", join(shell, "sh"));
	symlinkSync("/usr/bin/env", join(shell, "env"));
	symlinkSync(requireProgram("bash", process.env), join(shell, "bash"));
	executable(join(home, "host-only"), "exit 0");
	executable(
		join(home, "nix"),
		`[ "$2" != fail ] || exit 8
shift 2
cd "$DEV" || exit 1
exec /usr/bin/env -i HOME="$DEV" SHLVL=1 PATH="$DEV" MBX_CARGO_SHIM_DIR="$DEV" "$@"`,
	);
	executable(join(home, "nix-shell"), `exec /usr/bin/env -i HOME="$DEV" SHLVL=1 PATH="$DEV" /bin/sh -c "$3"`);
	stubEnv("DEV", shell);
	stubEnv("PATH", `${home}:${process.env.PATH}`);
	const host = unlimitedHost();
	const cases: [string[], string, number][] = [
		[["nix", "develop", "--command", "lake", "env", "secret *"], "lake env", 0],
		[["nix", "develop", "-c", "./lake", "build", "secret *"], "lake build", 0],
		[["nix", "develop", "-c", "true"], "true", 0],
		[["nix", "develop", "-c", "env", `PATH=${home}`, "host-only"], "host-only", 0],
		[
			[
				"nix",
				"develop",
				"-c",
				"sh",
				"-c",
				SHIM_FIRST,
				"sh",
				"env",
				"TOKEN=secret",
				"bash",
				"-eo",
				"pipefail",
				"-c",
				"lake env 'secret *'",
			],
			"lake env",
			0,
		],
		[["nix", "develop", "-c", "host-only"], "nix develop ?", 127],
		[["nix", "shell", "-c", "missing"], "nix shell ?", 127],
		[["nix-shell", "--pure", "--run", "lake build 'secret *'; missing"], "lake build; nix-shell ?", 127],
		[["nix", "develop", "fail", "-c", "host-only"], "nix develop ?", 8],
	];
	let cpu = 0;
	for (const [argv, , exit] of cases) {
		const metricsOut = join(home, randomUUID());
		expect(await gate(argv, { host, metricsOut })).toBe(exit);
		cpu += JSON.parse(readFileSync(metricsOut, "utf8")).cpuMs;
	}
	const waits = readWaits(0);
	const rows = readdirSync(logs)
		.sort()
		.flatMap((file) =>
			readFileSync(join(logs, file), "utf8")
				.trim()
				.split(/\n+/)
				.map((line) => JSON.parse(line)),
		);
	const names = cases.map(([, command]) => command);
	expect(waits).toMatchObject(names.map((command) => ({ command })));
	expect(rows.map((row) => row.command)).toEqual(names);
	expect(cpu).toBe(rows.reduce((sum, row) => sum + row.cpuMs, 0));
});

test.skipIf(process.platform === "win32")("cancelled Nix evaluation has no verified inner command", async () => {
	const { home } = hostMetricsConfig(false);
	stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
	const nix = join(home, "nix");
	const ready = join(home, "ready");
	const started = pipeReceipt(ready);
	writeFileSync(
		nix,
		`#!/bin/sh
: > "$READY"
exec sleep 60
`,
		{ mode: 0o755 },
	);
	stubEnv("READY", ready);
	const host = unlimitedHost();
	vi.useFakeTimers();
	try {
		const result = gate([nix, "develop", "-c", "true"], { host, timeout: 2000 });
		await started;
		vi.advanceTimersByTime(4000);
		expect(await result).toBe(124);
		expect(readWaits(0)).toMatchObject([{ command: "nix develop ?" }]);
	} finally {
		vi.useRealTimers();
	}
});

test.each([true, false])("outer gates record manual command resources only with hostMetrics=%s", async (enabled) => {
	const { home, logs } = hostMetricsConfig(enabled);
	const output = join(home, "unit.json");
	const host = unlimitedHost();
	expect(await gate([process.execPath, "-e", "process.exit(7)"], { host, metricsOut: output })).toBe(7);
	if (!enabled) {
		expect(existsSync(logs)).toBe(false);
		expect(existsSync(output)).toBe(false);
		return;
	}
	const file = join(logs, readdirSync(logs)[0]!);
	const records = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(records).toEqual([
		expect.objectContaining({
			kind: "gate",
			context: "manual",
			exit: 7,
			cancelled: false,
			waitReason: null,
			waited: { load: 0, queue: 0, memory: 0 },
			recipe: null,
			task: null,
			crate: null,
			cpuMs: expect.any(Number),
			peakMemBytes: expect.any(Number),
		}),
	]);
	expect(records[0]).toHaveProperty("peakWorkingSetBytes");
	expect(records[0]).not.toHaveProperty("session");
	const { cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes } = records[0];
	if (process.platform !== "win32") {
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({ cpuMs, peakMemBytes, ioReadBytes, ioWriteBytes });
	} else expect(existsSync(output)).toBe(false);
});

test.if(process.platform === "linux")("outer gates log the working set their scope held at its peak", async () => {
	const { logs } = hostMetricsConfig(true);
	const host = unlimitedHost();
	const held = 256 * 1024 * 1024;
	// Touched anonymous memory, held across several samples.
	const script = `const b = Buffer.alloc(${held}, 1); setTimeout(() => b.length, 1500);`;
	expect(await gate([process.execPath, "-e", script], { host })).toBe(0);
	const [record] = readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(record.peakWorkingSetBytes).toBeGreaterThanOrEqual(held);
	expect(record.peakWorkingSetBytes).toBeLessThanOrEqual(record.peakMemBytes);
});

test.if(process.platform === "linux")("nested task metrics stay in the outer cgroup", async () => {
	const { home, logs } = hostMetricsConfig(true);
	const output = join(home, "unit.json");
	const cgroups = join(home, "cgroups");
	const host = unlimitedHost();
	const nested = [
		process.execPath,
		bin,
		"gate",
		"--metrics-out",
		output,
		"/bin/sh",
		"-c",
		'cat /proc/self/cgroup >> "$1"',
		"sh",
		cgroups,
	];
	const outer = ["/bin/sh", "-c", 'cat /proc/self/cgroup >> "$1"; shift; exec "$@"', "sh", cgroups, ...nested];
	expect(await gate(outer, { host })).toBe(0);
	const [enclosing, child] = readFileSync(cgroups, "utf8").trim().split("\n");
	expect(child).toStartWith(`${enclosing!}/quest-gate-`);
	expect(JSON.parse(readFileSync(output, "utf8"))).toEqual({
		cpuMs: expect.any(Number),
		peakMemBytes: expect.any(Number),
		ioReadBytes: null,
		ioWriteBytes: null,
	});
	expect(
		readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")
			.trim()
			.split("\n"),
	).toHaveLength(1);
});

test.each([false, true])("opting out mid-run discards its readings even if re-enabled: %s", async (reenter) => {
	const { home, logs } = hostMetricsConfig(true);
	const output = join(home, "unit.json");
	const host = unlimitedHost();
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
	expect(await gate(command, { host, metricsOut: output })).toBe(0);
	expect(existsSync(logs)).toBe(false);
	expect(existsSync(output)).toBe(false);
});

test.skipIf(process.platform === "win32")("metrics output cannot replace an existing file", async () => {
	const { home } = hostMetricsConfig(true);
	const record = join(home, "existing.json");
	writeFileSync(record, '{"previous":true}\n');
	const host = unlimitedHost();
	// The refused write is only a warning: host metrics never change the command's outcome.
	const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
	expect(await gate(["true"], { host, metricsOut: record })).toBe(0);
	expect(warnings.mock.calls.some(([text]) => /host metrics: .*EEXIST/.test(String(text)))).toBe(true);
	warnings.mockRestore();
	expect(readFileSync(record, "utf8")).toBe('{"previous":true}\n');
});

test("automatic metrics errors preserve the command's outcome", async () => {
	const { home, logs } = hostMetricsConfig(true);
	const host = unlimitedHost();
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

// Windows reads the account's profile directory, with no `$HOME` to prefer.
test.skipIf(process.platform === "win32")(
	"the account's home ignores an overridden HOME, as older gates read it",
	() => {
		stubEnv("HOME", tempDir());
		const home = accountHome();
		expect(home).not.toBe(process.env.HOME);
		// Older Quests looked the account up in a child without `$HOME`, so both name the same ledger.
		expect(home).toBe(spawnedHome());
	},
);

test("the account lookup loads macOS libc by absolute path, never from the cwd", () => {
	// A bare leaf name lets dyld search the cwd, which may be a fork PR's worktree.
	expect(LIBC.darwin).toBe("/usr/lib/libSystem.B.dylib");
});

test.skipIf(process.platform === "win32")("an empty passwd home reads as no home, not a cwd-relative path", () => {
	const strings = new Uint8Array([0, ...new TextEncoder().encode("/home/a"), 0]);
	const entry = new Uint8Array(128);
	const at = (offset: number, start: number) =>
		new DataView(entry.buffer).setBigUint64(offset, BigInt(ptr(strings, start)), true);
	at(48, 0);
	expect(passwdDir(entry, 48)).toBeNull();
	at(48, 1);
	expect(passwdDir(entry, 48)).toBe("/home/a");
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

test("CPU pressure delays only the queue lane until a poll, preserving quick, light, priority and idle progress", async () => {
	const state = { now: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	const limits = { cpu: 128, memory: 64 * GiB };
	host.cpuPressure = () => (state.now === 0 ? { avg10: 42.9, avg60: 16.5 } : null);
	expect(await atOnce(limits, host, { charge: { ...unit, cpu: 38.63 } })).toBe("started");
	expect(await atOnce(limits, host, { lane: "priority" })).toBe("started");
	// Another heavy caller waits, while a quick or light one passes it but still heeds memory pressure and headroom.
	expect(await atOnce(limits, host, { charge: unit })).toBe("load");
	const pressed = { ...host, pressure: () => PRESSURE };
	for (const lane of ["quick", "light"] as const) {
		expect(await atOnce(limits, pressed, { lane, charge: unit })).toBe("memory");
		expect(await atOnce(limits, { ...host, memory: () => 0 }, { lane, charge: unit })).toBe("memory");
		expect(await atOnce(limits, host, { lane, charge: unit })).toBe("started");
	}
	const events: string[] = [];
	host.sleep = async (ms, _, version) => {
		expect(version).toBeUndefined();
		expect(ms).toBe(POLL_MS);
		state.now += ms;
	};
	const result = await admitted(limits, host, events, { charge: unit });
	expect(events).toEqual(["load"]);
	expect(result.waited.load).toBe(POLL_MS);
});

test("gate holds a command on CPU pressure only until it is quick, logging its lane and waits against the existing host metrics schema", async () => {
	const { logs } = hostMetricsConfig(true);
	const state = { now: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me, ...unit }]);
	host.cpuPressure = () => ({ avg10: 25, avg60: 20 });
	// On Windows hold() also sleeps here, until the command exits.
	host.sleep = (ms, signal) => {
		if (ms !== POLL_MS)
			return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
		state.now += ms;
		return Promise.reject(new Error("interrupted"));
	};
	const short = { ...unit, memory: LIGHT_MEMORY, ms: 1000, ok: true };
	const after = (count: number) => ({ ...fileRuns(tempDir()), read: () => Array(count).fill(short) });
	await expect(gate(["echo"], { host, runs: after(QUICK_RUNS - 1) })).rejects.toThrow("interrupted");
	// One more such run and CPU pressure no longer holds it.
	expect(await gate([process.execPath, "-e", ""], { host, runs: after(QUICK_RUNS) })).toBe(0);
	expect(await gate([process.execPath, "-e", ""], { host, runs: after(RECENT_RUNS) })).toBe(0);
	const entries = readFileSync(join(logs, readdirSync(logs)[0]!), "utf8")
		.trim()
		.split(/\n+/)
		.map((line) => JSON.parse(line));
	expect(entries.map(({ lane }) => lane)).toEqual(["queue", "quick", "light"]);
	expect(parseHostLogEntry(entries[0], Date.now())).toMatchObject({ waitReason: "load", waited: { load: POLL_MS } });
	expect(entries[1]).toMatchObject({ waitReason: null, waited: { load: 0, queue: 0, memory: 0 } });
});

test("gate admit --probe prints capacity without reserving, and excludes --try", async () => {
	const state = tempDir();
	const quotaFile = join(state, "provider-quota.json");
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("QUEST_PROVIDER_QUOTA_PATH", undefined);
	const runProbe = async () => {
		const output: string[] = [];
		const code = await main(["gate", "admit", "--probe"], {
			stdout: (line) => output.push(line),
			stderr: () => {},
		});
		return { code, json: JSON.parse(output.join("")) };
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

	expect(await main(["gate", "admit", "--probe", "--try"], { stdout: () => {}, stderr: () => {} })).toBe(2);
});
