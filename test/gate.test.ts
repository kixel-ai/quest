import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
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
import * as fs from "node:fs";
import { ptr } from "bun:ffi";
import { afterEach, describe, expect, mock, spyOn, test, vi } from "bun:test";
import {
	admit,
	alive,
	cpuLoad,
	CPU_SAMPLE_MS,
	GROUP_TREE,
	accountHome,
	LIBC,
	passwdDir,
	claimDirectory,
	spawnedHome,
	direct,
	fileHost,
	gate,
	gateSlots,
	group,
	inside,
	type Admission,
	type Host,
	type Limits,
	hostLimits,
	LEDGER_VERSION,
	linuxMemory,
	measure,
	memoryCgroups,
	MEMORY_STEP,
	type Owner,
	owner,
	processStart,
	memoryRoom,
	room,
	LOADAVG_RECENT_MS,
	PEAK_MS,
	RECENT_MS,
	SETTLE_MS,
	usableMemory,
	job,
	scope,
} from "../packages/cli/src/gate";
import { EXPIRED, gateLifetime } from "../packages/cli/src/gate-lifetime";
import { withPeak } from "../packages/cli/src/job";
import { filePeaks, reservation } from "../packages/cli/src/gate-peaks";
import {
	type GroupProbe,
	forwards,
	foregroundStat,
	interrupts,
	signalGroup,
	statProcess,
} from "../packages/cli/src/interrupt";
import { argumentBoundary, main } from "../packages/cli/src/main";
import { measuredRun, alive as ownerAlive, questScope, scopeGroup, START_LIMIT } from "../packages/cli/src/supervise";
import { readWaits } from "../packages/cli/src/waits";
import { created, onTerminal, onTestEnd, pipeReceipt, run, signalled, tempDir } from "./fixture";
import { stubEnv, unstubAllEnvs } from "./stubs";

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

test("limits derive from the host's CPUs and memory", () => {
	// The host-wide load is compared with twice every host CPU, not the
	// process's affinity subset, so an idle assigned CPU is not held back.
	expect(hostLimits(24, 64 * GiB)).toEqual({ load: 48, memory: 2 * GiB });
	// A small host still runs one command, and reserves a quarter of its RAM.
	expect(hostLimits(4, 2 * GiB)).toEqual({ load: 8, memory: GiB / 2 });
	expect(hostLimits().load).toBeGreaterThanOrEqual(2);
});

/** A real ledger in `directory`, with load, memory, and a clock the test controls. */
function testHost(
	directory: string,
	state: { now: number; load: number; memory: number },
	events: string[] = [],
): Host {
	return {
		...fileHost(directory, () => state.now),
		recent: RECENT_MS,
		load: () => state.load,
		memory: () => state.memory,
		accountsMemory: () => false,
		sleep: async (ms) => {
			events.push(`sleep ${ms}`);
			state.now += ms;
		},
	};
}

const signal = new AbortController().signal;

test("an idle host admits a burst at once, then spaces admissions from the previous one", async () => {
	const directory = tempDir();
	const state = { now: 5 * SETTLE_MS - 1, load: 1, memory: Infinity };
	const limits = { load: 4, memory: GiB };
	const sleeps = async () => {
		const events: string[] = [];
		await admit(limits, testHost(directory, state, events), signal);
		return events;
	};
	// Load 1 plus 0, 1, and 2 recent admissions stays under 4 CPUs.
	for (let i = 0; i < 3; i++) expect(await sleeps()).toEqual([]);
	// Now only the raw load has room: one at a time, waking as the interval ends,
	// even when it crosses what used to be a window boundary.
	state.now += 1;
	expect(await sleeps()).toEqual([`sleep ${SETTLE_MS - 1}`]);
	expect(await sleeps()).toEqual([`sleep ${SETTLE_MS}`]);
	// Every admission counts as recent for 15 seconds.
	state.now += 15_000 - 2 * SETTLE_MS;
	expect(await sleeps()).toEqual([]);
});

test("where the load is a 1-minute average, an admission counts as load for LOADAVG_RECENT_MS", () => {
	const limits = { load: 4, memory: GiB };
	const state = { now: 0, load: 1, memory: Infinity };
	const average = { ...testHost(tempDir(), state), recent: LOADAVG_RECENT_MS };
	const build = { id: "build", at: -10 * LOADAVG_RECENT_MS, ...me };
	// Three admissions 30 s ago that the load average has yet to show, on top of load 1, fill the 4 CPUs.
	const burst = [0, 1, 2].map((i) => ({ id: `${i}`, at: -LOADAVG_RECENT_MS / 2, ...me }));
	average.publish(average.ledger(), [build, ...burst]);
	expect(room(limits, average, 0)).toBe("load");
	// Busy CPUs show them by then, so where those measure the load they no longer count.
	expect(room(limits, { ...average, recent: RECENT_MS }, 0)).toBeNull();
	state.now += LOADAVG_RECENT_MS / 2;
	expect(room(limits, average, 0)).toBeNull();
});

test("each recent admission takes one command's memory from a shared free-memory sample", async () => {
	const directory = tempDir();
	// Memory has not yet reflected the first build, so every caller reads 6 GiB.
	const state = { now: 0, load: 0, memory: 6 * GiB };
	const limits = { load: 24, memory: 4 * GiB };
	const events: string[] = [];
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([]);
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
});

test("a running cold admission keeps its memory reservation past RECENT_MS until PEAK_MS", () => {
	const limits = { load: 8, memory: 2 * GiB };
	const state = { now: 0, load: 0, memory: 5 * GiB };
	const host = testHost(tempDir(), state);
	// Two cold builds still setting up, which available memory does not yet show.
	const builds = (at: number) => [
		{ id: "a", at, ...me },
		{ id: "b", at, ...me },
	];
	host.publish(host.ledger(), builds(-RECENT_MS - 1));
	expect(gateSlots(host)).toEqual({ running: 2, queued: 0 });
	// 5 GiB less their 4 GiB leaves less than one budget.
	expect(memoryRoom(limits, host, 0)).toBe(false);
	host.publish(host.ledger(), builds(-PEAK_MS - 1));
	expect(memoryRoom(limits, host, 0)).toBe(true);
});

test("load and memory pressure wait whatever the ledger holds", async () => {
	const events: string[] = [];
	const state = { now: 0, load: 9, memory: 0 };
	const host = testHost(tempDir(), state, events);
	// A build admitted long ago still runs, so the load is the gate's to wait out.
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		if (state.load > 4) state.load = 3;
		else state.memory = GiB;
	};
	await admit({ load: 4, memory: GiB }, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["load", `sleep ${SETTLE_MS}`, "memory", `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([build, { id: expect.any(String), at: 2 * SETTLE_MS, ...me }]);
});

test("load from outside the gate admits one command at a time while none runs", async () => {
	// Work outside the job holds a fresh macOS runner's load above its CPUs for the whole job.
	const directory = tempDir();
	const state = { now: 0, load: 12, memory: Infinity };
	const limits = { load: 3, memory: GiB };
	const finished = new Set<string>();
	const host = (events: string[]) => ({
		...testHost(directory, state, events),
		running: (admission: Admission) => !finished.has(admission.id),
	});
	const events: string[] = [];
	const lone = host(events);
	lone.sleep = async () => {
		throw new Error("a lone command waited for load it cannot wait out");
	};
	await admit(limits, lone, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([]);
	// The first command still runs, so the next waits for the load until it ends.
	const [first] = host([]).ledger().admissions;
	const next = host(events);
	next.sleep = async (ms) => {
		events.push(`sleep ${ms}`);
		state.now += ms;
		finished.add(first.id);
	};
	await admit(limits, next, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["load", `sleep ${SETTLE_MS}`]);
	expect(next.ledger().admissions.map(({ id }) => id)).toEqual([first.id, expect.any(String)]);
});

test("a running admission keeps its slot past RECENT_MS, and a finished one expires", async () => {
	const directory = tempDir();
	const now = 10 * RECENT_MS;
	const host = fileHost(directory, () => now);
	const exited = spawnSync(process.execPath, ["-e", ""]).pid;
	expect(alive(process.pid)).toBe(true);
	expect(alive(exited)).toBe(false);
	host.publish(host.ledger(), [
		{ id: "running", at: 0, ...me },
		{ id: "exited", at: 0, pid: exited },
		{ id: "unknown", at: 0 },
	]);
	expect(host.ledger().admissions.map((admission) => host.running(admission))).toEqual([true, false, false]);
	const events: string[] = [];
	// The running build's load is the gate's own, so it waits for the load to fall.
	const state = { now, load: 2, memory: Infinity };
	const busy = testHost(directory, state, events);
	busy.sleep = async (ms) => {
		events.push(`sleep ${ms}`);
		state.load = 0;
	};
	await admit({ load: 1, memory: 1 }, busy, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["load", `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([
		{ id: "running", at: 0, ...me },
		{ id: expect.any(String), at: now, ...me },
	]);
	// A malformed process ID reads as a version cut short.
	writeFileSync(join(directory, "100"), JSON.stringify([{ id: "a", at: 0, pid: -1 }]));
	expect(host.ledger()).toEqual({ version: 100, admissions: [] });
});

test("a running command that kept every CPU busy holds the host through a lull in the load", async () => {
	const events: string[] = [];
	// Between a build's phases, the load average falls below the host's CPUs.
	const state = { now: 0, load: 1, memory: Infinity };
	const host = testHost(tempDir(), state, events);
	const build = { id: "build", at: -10 * RECENT_MS, ...me, cores: 4 };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		// Its busiest minute now left one CPU free.
		const ledger = host.ledger();
		host.publish(
			ledger,
			ledger.admissions.map((admission) => (admission.id === build.id ? { ...build, cores: 3 } : admission)),
		);
	};
	await admit({ load: 4, memory: GiB }, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["load", `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([
		{ ...build, cores: 3 },
		{ id: expect.any(String), at: SETTLE_MS, ...me },
	]);
});

test("running commands' peaks count at most the host's, so builds taking turns on its CPUs count them once", async () => {
	// Two builds each kept three of four CPUs busy in the last minute, but took turns: the host peaked at three.
	const state = { now: 0, load: 1, memory: Infinity };
	const host = testHost(tempDir(), state);
	expect(
		host.publish(host.ledger(), [
			{ id: "a", at: -10 * RECENT_MS, ...me, cores: 3 },
			{ id: "b", at: -10 * RECENT_MS, ...me, cores: 3 },
		]),
	).toBe(true);
	let peak: number | undefined = 3;
	host.peak = () => peak;
	expect(room({ load: 4, memory: GiB }, host, 0)).toBeNull();
	// Without the host's history, their peaks add up and fill every CPU.
	peak = undefined;
	expect(room({ load: 4, memory: GiB }, host, 0)).toBe("load");
	// Once one ends, it counts for nothing, whatever the host's peak.
	peak = Infinity;
	host.publish(host.ledger(), [{ id: "b", at: -10 * RECENT_MS, ...me, cores: 3 }]);
	expect(room({ load: 4, memory: GiB }, host, 0)).toBeNull();
});

/**
 * A fake `/proc/stat` of `cpus` CPUs, whose aggregate line `advance` adds ticks to, and whose `procs_running`, the
 * tasks on or waiting for a CPU, `runnable` sets; one, the reader itself, by default.
 */
function procStat(cpus: number) {
	const proc = tempDir();
	const ticks = { user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0, guest: 0 };
	let running = 1;
	const write = () => {
		const line = (name: string) => `${name} ${Object.values(ticks).map(Math.round).join(" ")} 0\n`;
		const each = Array.from({ length: cpus }, (_, cpu) => line(`cpu${cpu}`)).join("");
		writeFileSync(join(proc, "stat"), `${line("cpu")}${each}intr 1 0\nprocs_running ${running}\nprocs_blocked 0\n`);
	};
	write();
	return {
		proc,
		runnable(tasks: number) {
			running = tasks;
			write();
		},
		/** Run the CPUs for `ms` at 100 ticks a second, busy `user` of the time and waiting on disk `iowait` of it. */
		advance(ms: number, user: number, iowait = 0) {
			const all = (ms / 1000) * 100 * cpus;
			ticks.user += all * user;
			// Guest time is counted in user time too.
			ticks.guest += all * user;
			ticks.iowait += all * iowait;
			ticks.idle += all * (1 - user - iowait);
			write();
		},
	};
}

test("busy CPUs leave out I/O wait, and are measured from samples every gate on the host shares", () => {
	const { proc, advance, runnable } = procStat(4);
	const file = join(tempDir(), "ledger", "cpu");
	// The first caller only samples.
	expect(cpuLoad(proc, file, 0)).toBeUndefined();
	// Three of four CPUs wait on disk, which a load average counts as load, and half of one is busy.
	advance(CPU_SAMPLE_MS, 0.125, 0.75);
	expect(cpuLoad(proc, file, CPU_SAMPLE_MS)?.now).toBeCloseTo(0.5);
	// A sample less than CPU_SAMPLE_MS newer is not recorded, so another caller measures from the first.
	advance(CPU_SAMPLE_MS / 2, 0.125, 0.75);
	expect(cpuLoad(proc, file, 1.5 * CPU_SAMPLE_MS)?.now).toBeCloseTo(0.5);
	expect(JSON.parse(readFileSync(file, "utf8")).map(({ at }: { at: number }) => at)).toEqual([0, CPU_SAMPLE_MS]);
	// Measured over the last SETTLE_MS once samples reach that far back: 1.5 s at half a CPU, then two CPUs.
	advance(SETTLE_MS - 1.5 * CPU_SAMPLE_MS, 0.5);
	expect(cpuLoad(proc, file, SETTLE_MS)?.now).toBeCloseTo(1.55);
	advance(SETTLE_MS, 0.7);
	expect(cpuLoad(proc, file, 2 * SETTLE_MS)?.now).toBeCloseTo(2.8);
	// Every CPU busy reads as the CPU count, plus the runnable tasks beyond it waiting for one.
	advance(SETTLE_MS, 1);
	runnable(4);
	expect(cpuLoad(proc, file, 3 * SETTLE_MS)?.now).toBeCloseTo(4);
	runnable(11);
	expect(cpuLoad(proc, file, 3 * SETTLE_MS)).toEqual({ now: expect.closeTo(11), peak: expect.closeTo(4) });
	runnable(1);
	// The current span needs a sample within twice that, and samples dated in the future by a clock stepped backward are dropped.
	advance(3 * SETTLE_MS, 0.5);
	expect(cpuLoad(proc, file, 6 * SETTLE_MS)).toBeUndefined();
	expect(cpuLoad(proc, file, -SETTLE_MS)).toBeUndefined();
	// A file cut short reads as no samples.
	writeFileSync(file, "[");
	expect(cpuLoad(proc, file, SETTLE_MS + CPU_SAMPLE_MS)).toBeUndefined();
});

test("the host's peak busy CPUs hold its busiest span for PEAK_MS", () => {
	const { proc, advance } = procStat(4);
	const file = join(tempDir(), "cpu");
	expect(cpuLoad(proc, file, 0)).toBeUndefined();
	advance(SETTLE_MS, 0.5);
	expect(cpuLoad(proc, file, SETTLE_MS)?.peak).toBeCloseTo(2);
	advance(SETTLE_MS, 0.75);
	expect(cpuLoad(proc, file, 2 * SETTLE_MS)?.peak).toBeCloseTo(3);
	// One CPU busy since, which the busiest span outweighs until it is PEAK_MS old.
	for (let now = 3 * SETTLE_MS; now < 2 * SETTLE_MS + PEAK_MS; now += SETTLE_MS) {
		advance(SETTLE_MS, 0.25);
		expect(cpuLoad(proc, file, now)?.peak).toBeCloseTo(3);
	}
	advance(SETTLE_MS, 0.25);
	expect(cpuLoad(proc, file, 2 * SETTLE_MS + PEAK_MS)).toEqual({
		now: expect.closeTo(1),
		peak: expect.closeTo(1),
	});
});

test("busy CPUs are measured from the sample nearest SETTLE_MS old", () => {
	const { proc, advance } = procStat(4);
	const file = join(tempDir(), "cpu");
	expect(cpuLoad(proc, file, 0)).toBeUndefined();
	advance(SETTLE_MS, 0);
	expect(cpuLoad(proc, file, SETTLE_MS)?.now).toBe(0);
	// Of samples 9.9 and 4.9 seconds old, the younger spans only the burst since.
	advance(SETTLE_MS - 100, 0.9);
	expect(cpuLoad(proc, file, 2 * SETTLE_MS - 100)?.now).toBeCloseTo(3.6);
});

test("a host whose CPUs wait on disk admits, and one whose CPUs are all busy admits up to twice its CPUs", async () => {
	const { proc, advance } = procStat(4);
	const file = join(tempDir(), "cpu");
	const limits = hostLimits(4, Infinity);
	const state = { now: 0, load: 0, memory: Infinity };
	// Half a CPU busy and three waiting on disk, which a load average counts as load.
	const events: string[] = [];
	const host = testHost(tempDir(), state, events);
	host.load = () => cpuLoad(proc, file, state.now)?.now;
	host.sleep = async (ms) => {
		events.push(`sleep ${ms}`);
		state.now += ms;
		advance(ms, 0.125, 0.75);
	};
	// A build admitted long ago still runs, so the load is the gate's to wait out.
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	// With no sample yet, the first caller waits one sample for it, then starts at once.
	await admit(limits, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([`sleep ${CPU_SAMPLE_MS}`]);
	// A compile burst keeps every CPU busy, which reads as 4 of the 8 the limit allows: with the
	// first admission still recent, three more start at once.
	state.now += SETTLE_MS;
	advance(SETTLE_MS, 1);
	events.length = 0;
	for (let i = 0; i < 3; i++) await admit(limits, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([]);
	// The next would reach the limit, so it waits out the spacing after them.
	await admit(limits, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
	const burst = CPU_SAMPLE_MS + SETTLE_MS;
	expect(host.ledger().admissions.map(({ id, at }) => (id === "build" ? id : at))).toEqual([
		"build",
		CPU_SAMPLE_MS,
		burst,
		burst,
		burst,
		burst + SETTLE_MS,
	]);
});

test("a saturated host with a long run queue stops admitting", async () => {
	const { proc, advance, runnable } = procStat(4);
	const file = join(tempDir(), "cpu");
	const limits = hostLimits(4, Infinity);
	const state = { now: 0, load: 0, memory: Infinity };
	const events: string[] = [];
	const host = testHost(tempDir(), state, events);
	host.load = () => cpuLoad(proc, file, state.now)?.now;
	host.publish(host.ledger(), [{ id: "build", at: -10 * RECENT_MS, ...me }]);
	expect(cpuLoad(proc, file, state.now)).toBeUndefined();
	// Every CPU busy with 9 more tasks waiting for one reads as load 13, over the 8 allowed.
	state.now += SETTLE_MS;
	advance(SETTLE_MS, 1);
	runnable(13);
	expect(room(limits, host, 0)).toBe("load");
	const stop = new AbortController();
	host.sleep = async (ms) => {
		events.push(`sleep ${ms}`);
		stop.abort();
	};
	await expect(admit(limits, host, stop.signal, { waiting: (reason) => events.push(reason) })).rejects.toThrow();
	expect(events).toEqual(["load", `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions.map(({ id }) => id)).toEqual(["build"]);
	// Once the queue drains to the CPUs' own tasks, the same busy host admits again.
	runnable(4);
	expect(room(limits, host, 0)).toBeNull();
});

test("cold commands start at once up to twice the CPUs and 2 GiB each, and short memory still holds them", async () => {
	/** How many cold commands start at once on a host reading `state`, and what holds the next one. */
	const burst = async (limits: Limits, state: { now: number; load: number; memory: number }, running = false) => {
		const host = testHost(tempDir(), state);
		if (running) host.publish(host.ledger(), [{ id: "build", at: -10 * RECENT_MS, ...me }]);
		for (let started = 0; ; started++) {
			const stop = new AbortController();
			let held = "spacing";
			host.sleep = async () => stop.abort();
			try {
				await admit(limits, host, stop.signal, {
					waiting: (reason) => {
						held = reason;
						stop.abort();
					},
				});
			} catch {
				return { started, held };
			}
		}
	};
	const idle = () => ({ now: 0, load: 0, memory: 20 * GiB });
	// An idle 16-CPU host with 20 GiB available starts ten 2 GiB budgets at once.
	expect(await burst(hostLimits(16, 64 * GiB), idle())).toEqual({ started: 10, held: "spacing" });
	// With every CPU busy under a running build and no run queue, sixteen more start before the load reaches 32.
	const busy = { now: 0, load: 16, memory: Infinity };
	expect(await burst(hostLimits(16, 64 * GiB), busy, true)).toEqual({ started: 16, held: "spacing" });
	// Less available memory than one budget still holds every cold command.
	const short = { now: 0, load: 0, memory: 1.5 * GiB };
	expect(await burst(hostLimits(16, 64 * GiB), short, true)).toEqual({ started: 0, held: "memory" });
});

/** Run `measure` over `busy`, the CPUs its command keeps busy over each SETTLE_MS, undefined before its scope exists; returns what it publishes. */
async function measured(busy: (number | undefined)[]) {
	const state = { now: 0, load: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me }]);
	let usage: number | undefined;
	let total = 0;
	host.usage = () => usage;
	let samples = 0;
	host.load = () => {
		samples++;
		return 0;
	};
	const published: string[] = [];
	const publish = host.publish;
	host.publish = (base, admissions) => {
		published.push(`${admissions[0].cores} at ${state.now}`);
		return publish(base, admissions);
	};
	const stop = new AbortController();
	host.sleep = async (ms) => {
		if (busy.length === 0) {
			stop.abort();
			throw stop.signal.reason;
		}
		state.now += ms;
		const cores = busy.shift();
		if (cores === undefined) return;
		total += cores * ms * 1000;
		usage = total;
	};
	await measure(host, { id: "build", group: () => buildGroup }, stop.signal);
	return { published, admissions: host.ledger().admissions, samples };
}

test("a gate records the most CPUs its command kept busy in the last minute", async () => {
	// Before systemd creates the scope, an idle first reading, a build on four CPUs, then its
	// tests on one for over a minute.
	const { published, admissions } = await measured([undefined, 0, 4, 4, ...Array(PEAK_MS / SETTLE_MS).fill(1)]);
	// The build's last sample, at 20 s, holds its four CPUs for a minute.
	expect(published).toEqual([`4 at ${3 * SETTLE_MS}`, `1 at ${4 * SETTLE_MS + PEAK_MS}`]);
	expect(admissions).toEqual([{ id: "build", at: 0, ...me, cores: 1 }]);
});

test("a gate records its command's burst before the first sample", async () => {
	const { published, samples } = await measured([4, ...Array(PEAK_MS / SETTLE_MS).fill(0)]);
	expect(published).toEqual([`4 at ${SETTLE_MS}`, `0 at ${SETTLE_MS + PEAK_MS}`]);
	// Each sample also samples the host's CPUs, for gates arriving meanwhile.
	expect(samples).toBe(1 + PEAK_MS / SETTLE_MS);
});

/** The cgroup of a gated build's scope. */
const buildGroup = "/sys/fs/cgroup/background.slice/quest-gate-build.scope";

/** A gated build admitted at `at`, whose gate recorded its scope's cgroup and, if given, the most it held. */
const measuredBuild = (at: number, memory?: number) => ({
	id: "build",
	at,
	...me,
	group: buildGroup,
	...(memory !== undefined && { memory }),
});

test("a running command's peak beyond what it holds now queues a check that available memory would admit", async () => {
	const events: string[] = [];
	// The build peaked at 10 GiB and lulls at 2, so 9 GiB are available but only 1 is free of it.
	const state = { now: 0, load: 0, memory: 9 * GiB };
	const host = testHost(tempDir(), state, events);
	expect(host.publish(host.ledger(), [measuredBuild(-10 * RECENT_MS, 10 * GiB)])).toBe(true);
	let build: number | undefined = 2 * GiB;
	host.held = (group) => (group === buildGroup ? build : undefined);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		// It ends, and its scope with it.
		build = undefined;
	};
	await admit({ load: 4, memory: 4 * GiB }, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["memory", `sleep ${SETTLE_MS}`]);
});

test("a measured command reserves only what its peak adds beyond what available memory shows", () => {
	const limits = { load: 8, memory: 4 * GiB };
	const state = { now: 0, load: 0, memory: 5 * GiB };
	const directory = tempDir();
	const host = testHost(directory, state);
	let held = 10 * GiB;
	host.held = () => held;
	// At its peak, a build admitted long ago adds nothing to what available memory shows.
	host.publish(host.ledger(), [measuredBuild(-10 * RECENT_MS, 10 * GiB)]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	held = 8 * GiB;
	expect(memoryRoom(limits, host, 0)).toBe(false);
	// One whose gate has not sampled a peak yet counts at what it holds now.
	host.publish(host.ledger(), [measuredBuild(-10 * RECENT_MS)]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	// A recent one, not yet reflected, reserves one command's memory, less what it holds beyond that.
	held = 3 * GiB;
	host.publish(host.ledger(), [measuredBuild(0, 3 * GiB)]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	// One its gate has not measured yet reserves a whole command's memory, as a kernel without cgroup memory leaves it.
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me }]);
	expect(memoryRoom(limits, host, 0)).toBe(false);
	// One whose scope is gone ended, and available memory already shows what it freed.
	host.publish(host.ledger(), [measuredBuild(0, 3 * GiB)]);
	host.held = () => undefined;
	expect(memoryRoom(limits, host, 0)).toBe(true);
	// A peak that is not a byte count reads as a version cut short.
	writeFileSync(join(directory, "99"), JSON.stringify([{ ...measuredBuild(0), memory: -1 }]));
	expect(host.ledger()).toEqual({ version: 99, admissions: [] });
	// A cgroup other than a gate scope's reads as a version cut short.
	const outside = `${buildGroup}/../../../../etc/quest-gate-x.scope`;
	writeFileSync(join(directory, "100"), JSON.stringify([{ id: "build", at: 0, ...me, group: outside }]));
	expect(host.ledger()).toEqual({ version: 100, admissions: [] });
});

test("cheap commands start together on their reservations, where whole commands' memory would space them", async () => {
	const limits = { load: 24, memory: 4 * GiB };
	// Memory has not yet reflected any of them, so every caller reads 5 GiB.
	const state = { now: 0, load: 0, memory: 5 * GiB };
	const directory = tempDir();
	const events: string[] = [];
	for (let i = 0; i < 4; i++)
		await admit(limits, testHost(directory, state, events), signal, {
			waiting: (reason) => events.push(reason),
			reserve: GiB / 2,
		});
	expect(events).toEqual([]);
	expect(testHost(directory, state).ledger().admissions).toEqual(
		Array.from({ length: 4 }, () => ({ id: expect.any(String), at: 0, ...me, reserve: GiB / 2 })),
	);
	// A cold command still reserves a whole command's memory, which leaves the 3 GiB after theirs short.
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
});

test("a recent command that ended reserves nothing, whether its gate or only its scope is gone", () => {
	const limits = { load: 8, memory: 4 * GiB };
	const state = { now: 0, load: 0, memory: 5 * GiB };
	const host = testHost(tempDir(), state);
	host.held = () => undefined;
	const gone = { id: "gone", at: 0, pid: 1, start: "never" };
	// Its gate ended, though it had not measured anything yet; another's scope is gone while its gate finishes.
	host.publish(host.ledger(), [gone, measuredBuild(0, 3 * GiB)]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	// One whose gate runs and has no scope sampled yet still reserves what it claimed.
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me, reserve: 2 * GiB }]);
	expect(memoryRoom(limits, host, 0)).toBe(false);
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me, reserve: GiB / 2 }]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
});

test("a measured recent command reserves the larger of its reservation and its peak beyond what it holds", () => {
	const limits = { load: 8, memory: 4 * GiB };
	const state = { now: 0, load: 0, memory: 5 * GiB };
	const host = testHost(tempDir(), state);
	let held = GiB / 4;
	host.held = () => held;
	// A cheap command holding a quarter GiB of its half GiB claims the other quarter.
	host.publish(host.ledger(), [{ ...measuredBuild(0, GiB / 4), reserve: GiB / 2 }]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	state.memory = 4 * GiB + GiB / 8;
	expect(memoryRoom(limits, host, 0)).toBe(false);
	// One that outgrew its reservation and lulls reserves its peak's growth instead.
	held = GiB;
	state.memory = 6 * GiB;
	host.publish(host.ledger(), [{ ...measuredBuild(0, 3 * GiB), reserve: GiB / 2 }]);
	expect(memoryRoom(limits, host, 0)).toBe(true);
	state.memory = 6 * GiB - 1;
	expect(memoryRoom(limits, host, 0)).toBe(false);
});

test("a cheap caller never passes a heavier one queued ahead unless the host has room for both", async () => {
	const limits = { load: 24, memory: 4 * GiB };
	const state = { now: 0, load: 0, memory: 4 * GiB + GiB / 4 };
	const events: string[] = [];
	const host = testHost(tempDir(), state, events);
	const heavy = { id: "heavy", at: 0, ...me, queued: true as const };
	expect(host.publish(host.ledger(), [heavy])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		// The heavy caller starts, and the host's memory shows it.
		const ledger = host.ledger();
		host.publish(
			ledger,
			ledger.admissions.filter(({ id }) => id !== "heavy"),
		);
		state.memory = GiB;
	};
	await admit(limits, host, signal, { waiting: (reason) => events.push(reason), reserve: GiB / 2 });
	expect(events).toEqual(["queue", `sleep ${SETTLE_MS}`]);
	// With room for both, the same caller starts at once behind it.
	const roomy = testHost(tempDir(), { now: 0, load: 0, memory: 5 * GiB }, events);
	expect(roomy.publish(roomy.ledger(), [heavy])).toBe(true);
	events.length = 0;
	await admit(limits, roomy, signal, { waiting: (reason) => events.push(reason), reserve: GiB / 2 });
	expect(events).toEqual([]);
	// An agent's check counts a cheap queued caller at its reservation, and its own work at a whole command's.
	const queued = testHost(tempDir(), { now: 0, load: 0, memory: 8 * GiB + GiB / 2 });
	queued.publish(queued.ledger(), [{ ...heavy, reserve: GiB / 2 }]);
	expect(room(limits, queued, 1)).toBeNull();
	queued.publish(queued.ledger(), [heavy]);
	expect(room(limits, queued, 1)).toBe("queue");
});

test("a gate publishes its scope's cgroup once the kernel reports the scope's memory, and the most it held", async () => {
	const state = { now: 0, load: 0, memory: Infinity };
	const host = testHost(tempDir(), state);
	host.publish(host.ledger(), [{ id: "build", at: 0, ...me }]);
	host.usage = () => 0;
	// Before the scope exists, then for good, holding 2 GiB, then 5, then lulling.
	const samples = [
		{ group: undefined, held: undefined },
		{ group: buildGroup, held: 2 * GiB },
		{ group: buildGroup, held: 5 * GiB - MEMORY_STEP + 1 },
		// Within the step it rounds up to, a rise rewrites nothing.
		{ group: buildGroup, held: 5 * GiB },
		{ group: buildGroup, held: 3 * GiB },
	];
	let sample: { group?: string; held?: number } = {};
	host.accountsMemory = () => true;
	host.held = (group) => (group === sample.group ? sample.held : undefined);
	const published: string[] = [];
	const publish = host.publish;
	host.publish = (base, admissions) => {
		published.push(`${admissions[0].group} ${(admissions[0].memory ?? 0) / GiB} GiB at ${state.now}`);
		return publish(base, admissions);
	};
	const stop = new AbortController();
	host.sleep = async () => {
		const next = samples.shift();
		if (next === undefined) {
			stop.abort();
			throw stop.signal.reason;
		}
		state.now += SETTLE_MS;
		sample = next;
	};
	await measure(host, { id: "build", group: () => sample.group }, stop.signal);
	expect(published).toEqual([`${buildGroup} 2 GiB at ${2 * SETTLE_MS}`, `${buildGroup} 5 GiB at ${3 * SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([{ ...measuredBuild(0, 5 * GiB), cores: 0 }]);
});

test("a scope's memory is read from cgroup files, less inactive file cache", () => {
	const proc = tempDir();
	const cgroups = tempDir();
	mkdirSync(join(proc, "self"));
	writeFileSync(join(proc, "self/cgroup"), "0::/user.slice/gate.scope\n");
	const scope = join(cgroups, "user.slice/gate.scope");
	mkdirSync(scope, { recursive: true });
	expect(memoryCgroups(proc, cgroups)).toBe(false);
	// Inactive file cache, which available memory counts as free, is not held. The kernel's peak, file cache
	// included, is not read.
	writeFileSync(join(scope, "memory.current"), `${10 * GiB}\n`);
	writeFileSync(join(scope, "memory.peak"), `${30 * GiB}\n`);
	writeFileSync(join(scope, "memory.stat"), `anon ${2 * GiB}\ninactive_file ${8 * GiB}\n`);
	expect(memoryCgroups(proc, cgroups)).toBe(process.platform === "linux");
	const host = fileHost(tempDir());
	expect(host.held(scope)).toBe(2 * GiB);
	expect(host.held(join(cgroups, "gone.scope"))).toBeUndefined();
});

test("a priority caller waits for memory, never for load, even while a gated command runs", async () => {
	const directory = tempDir();
	const state = { now: 0, load: 99, memory: 0 };
	const limits = { load: 4, memory: GiB };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	// A build admitted long ago still runs, so an ordinary caller would wait out the load.
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	expect(host.publish(host.ledger(), [build])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		state.memory = 8 * GiB;
	};
	await admit(limits, host, signal, { waiting: (reason) => events.push(reason), priority: true });
	expect(events).toEqual(["memory", `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([build, { id: expect.any(String), at: SETTLE_MS, ...me }]);
	// Its admission takes headroom from an ordinary caller once the load falls.
	state.load = 3;
	const ordinary: string[] = [];
	await admit(limits, testHost(directory, state, ordinary), signal, { waiting: (reason) => ordinary.push(reason) });
	expect(ordinary).toEqual([`sleep ${SETTLE_MS}`]);
});

test("waiting callers start in arrival order, a later one first only while the host has room for both", async () => {
	const limits = { load: 4, memory: GiB };
	// A build still runs, and an earlier caller waits for its turn.
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	const earlier = { id: "earlier", at: 0, ...me, queued: true };
	const directory = tempDir();
	const state = { now: 0, load: 3, memory: Infinity };
	const events: string[] = [];
	const host = testHost(directory, state, events);
	expect(host.publish(host.ledger(), [build, earlier])).toBe(true);
	const sleep = host.sleep;
	host.sleep = async (ms, signal) => {
		await sleep(ms, signal);
		// The earlier caller takes its turn.
		const ledger = host.ledger();
		const rest = ledger.admissions.filter(({ id }) => id !== "earlier");
		if (rest.length < ledger.admissions.length)
			expect(host.publish(ledger, [...rest, { id: "started", at: state.now, ...me }])).toBe(true);
	};
	// Alone, this caller would start at once; behind the earlier one, it waits, then spaces itself.
	await admit(limits, host, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual(["queue", `sleep ${SETTLE_MS}`, `sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([
		build,
		{ id: "started", at: SETTLE_MS, ...me },
		{ id: expect.any(String), at: 2 * SETTLE_MS, ...me },
	]);
	// With room for both, it starts at once and leaves the earlier caller's place.
	const roomy = testHost(tempDir(), { now: 0, load: 2, memory: Infinity }, events);
	expect(roomy.publish(roomy.ledger(), [build, earlier])).toBe(true);
	events.length = 0;
	await admit(limits, roomy, signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([]);
	expect(roomy.ledger().admissions).toEqual([build, earlier, { id: expect.any(String), at: 0, ...me }]);
});

test("an admission reports how long CPUs and memory held it, but not the spacing", async () => {
	const limits = { load: 4, memory: GiB };
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	const state = { now: 0, load: 5, memory: GiB / 2 };
	const host = testHost(tempDir(), state);
	expect(host.publish(host.ledger(), [build])).toBe(true);
	// Both short for one sleep, then memory alone for one, then room.
	const steps = [{ load: 1 }, { memory: Infinity }];
	const settle = host.sleep;
	host.sleep = async (ms, abort) => {
		await settle(ms, abort);
		Object.assign(state, steps.shift());
	};
	const { waited } = await admit(limits, host, signal);
	expect(waited).toEqual({ load: SETTLE_MS, memory: 2 * SETTLE_MS });

	// Behind a queued caller, the queue's wait counts toward the CPUs that lack room for both; spacing counts toward neither.
	const queued = testHost(tempDir(), { now: 0, load: 3, memory: Infinity });
	expect(queued.publish(queued.ledger(), [build, { id: "earlier", at: 0, ...me, queued: true }])).toBe(true);
	const sleep = queued.sleep;
	queued.sleep = async (ms, abort) => {
		await sleep(ms, abort);
		const ledger = queued.ledger();
		const rest = ledger.admissions.filter(({ id }) => id !== "earlier");
		if (rest.length < ledger.admissions.length)
			expect(queued.publish(ledger, [...rest, { id: "started", at: SETTLE_MS, ...me }])).toBe(true);
	};
	expect((await admit(limits, queued, signal)).waited).toEqual({ load: SETTLE_MS, memory: 0 });
});

test("a place frees once its gate ends or its caller cancels, or RECENT_MS after its last refresh without a start", async () => {
	const limits = { load: 4, memory: GiB };
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	const exited = spawnSync(process.execPath, ["-e", ""]).pid;
	const directory = tempDir();
	const state = { now: 0, load: 3, memory: Infinity };
	const host = testHost(directory, state);
	expect(
		host.publish(host.ledger(), [
			build,
			{ id: "ended", at: 0, pid: exited, queued: true },
			{ id: "reused", at: 0, pid: process.pid, start: "an earlier process", queued: true },
			{ id: "unrefreshed", at: -RECENT_MS, pid: process.pid, queued: true },
		]),
	).toBe(true);
	const events: string[] = [];
	await admit(limits, testHost(directory, state, events), signal, { waiting: (reason) => events.push(reason) });
	expect(events).toEqual([]);
	expect(host.ledger().admissions).toEqual([build, { id: expect.any(String), at: 0, ...me }]);
	// A place refreshed within RECENT_MS still holds, and a cancelled caller behind it leaves the queue.
	const fresh = { id: "fresh", at: -RECENT_MS / 2, pid: process.pid, queued: true };
	const queued = testHost(tempDir(), state);
	expect(queued.publish(queued.ledger(), [build, fresh])).toBe(true);
	const controller = new AbortController();
	const waited: string[] = [];
	queued.sleep = async () => {
		expect(queued.ledger().admissions).toEqual([
			build,
			fresh,
			expect.objectContaining({ queued: true, ...recorded }),
		]);
		controller.abort(new Error("cancelled"));
	};
	await expect(
		admit(limits, queued, controller.signal, { waiting: (reason) => waited.push(reason) }),
	).rejects.toThrow("cancelled");
	expect(waited).toEqual(["queue"]);
	expect(queued.ledger().admissions).toEqual([build, fresh]);
});

test("a priority caller goes ahead of the queue", async () => {
	const limits = { load: 4, memory: GiB };
	const build = { id: "build", at: -10 * RECENT_MS, ...me };
	const earlier = { id: "earlier", at: 0, ...me, queued: true };
	const directory = tempDir();
	const state = { now: 0, load: 3, memory: Infinity };
	const host = testHost(directory, state);
	expect(host.publish(host.ledger(), [build, earlier])).toBe(true);
	const events: string[] = [];
	await admit(limits, testHost(directory, state, events), signal, { priority: true });
	expect(events).toEqual([]);
	expect(host.ledger().admissions).toEqual([build, earlier, { id: expect.any(String), at: 0, ...me }]);
});

test("a lone priority caller starts at once on load from outside the gate", async () => {
	// No gated command runs, so the load is work the gate cannot wait out.
	const state = { now: 0, load: 12, memory: Infinity };
	const limits = { load: 3, memory: GiB };
	const host = { ...testHost(tempDir(), state), running: () => false };
	host.sleep = async () => {
		throw new Error("a lone command waited for load it cannot wait out");
	};
	await admit(limits, host, signal, { priority: true });
	expect(host.ledger().admissions).toEqual([{ id: expect.any(String), at: 0, ...me }]);
});

test("a burst that all read the ledger before any records admits only what the rule allows", async () => {
	const directory = tempDir();
	const state = { now: 0, load: 1, memory: Infinity };
	const limits = { load: 2, memory: GiB };
	const events: string[] = [];
	const late = testHost(directory, state, events);
	const publish = late.publish;
	let raced = false;
	late.publish = (base, admissions) => {
		// Another caller read the same empty ledger and publishes first.
		if (!raced) {
			raced = true;
			const other = testHost(directory, state);
			expect(other.publish(other.ledger(), [{ id: "other", at: state.now }])).toBe(true);
		}
		return publish(base, admissions);
	};
	await admit(limits, late, signal);
	// The late caller saw the other admission once its publish failed, and spaced itself.
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
	expect(late.ledger().admissions.map(({ at }) => at)).toEqual([0, SETTLE_MS]);
});

test("a caller stalled after sampling the host decides again and records when it published", async () => {
	const directory = tempDir();
	const state = { now: 0, load: 0, memory: Infinity };
	const limits = { load: 1, memory: 1 };
	const stalled = testHost(directory, state);
	let stalls = 1;
	stalled.memory = () => {
		// Descheduled between reading the clock and publishing.
		if (stalls-- > 0) state.now += SETTLE_MS;
		return state.memory;
	};
	await admit(limits, stalled, signal);
	expect(stalled.ledger().admissions).toEqual([{ id: expect.any(String), at: SETTLE_MS, ...me }]);
	// The next caller spaces itself from the publication, not from the stale sample.
	const events: string[] = [];
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
});

test("a stalled caller cannot publish into a version already pruned", () => {
	const directory = tempDir();
	const host = fileHost(directory, () => 0);
	expect(host.publish(host.ledger(), [{ id: "a", at: 0 }])).toBe(true);
	const stale = host.ledger();
	for (const id of ["b", "c"]) {
		const base = host.ledger();
		expect(host.publish(base, [...base.admissions, { id, at: 0 }])).toBe(true);
	}
	expect(readdirSync(directory)).toEqual(["3"]);
	// Version 2 is free again, but outside the ledger's history.
	expect(host.publish(stale, [...stale.admissions, { id: "stale", at: 0 }])).toBe(false);
	expect(readdirSync(directory)).toEqual(["3"]);
	expect(host.ledger().admissions.map(({ id }) => id)).toEqual(["a", "b", "c"]);
});

test("a caller that dies mid-admission blocks no one past RECENT_MS", async () => {
	const directory = tempDir();
	// Drafts age by file time, so this clock is the real one.
	const state = { now: Date.now(), load: 0, memory: Infinity };
	const host = testHost(directory, state);
	// One caller died RECENT_MS ago after publishing, another before it could link its draft.
	expect(host.publish(host.ledger(), [{ id: "dead", at: state.now - RECENT_MS }])).toBe(true);
	const draft = join(directory, "dead.tmp");
	writeFileSync(draft, "[");
	// Older than either platform's recent window, which `fileHost` prunes drafts by.
	const stale = new Date(state.now - 2 * LOADAVG_RECENT_MS);
	utimesSync(draft, stale, stale);
	writeFileSync(join(directory, "live.tmp"), "[");
	const events: string[] = [];
	await admit({ load: 1, memory: 1 }, testHost(directory, state, events), signal);
	expect(events).toEqual([]);
	// The stale draft is gone; one still being written stays.
	expect(readdirSync(directory).sort()).toEqual(["3", "live.tmp"]);
	// A version cut short, as by power loss, reads as empty rather than wedging every caller.
	writeFileSync(join(directory, "100"), "");
	expect(host.ledger()).toEqual({ version: 100, admissions: [] });
});

test("expired admissions do not count, wherever they sit in the ledger", async () => {
	const directory = tempDir();
	const now = 10 * RECENT_MS;
	const host = fileHost(directory, () => now);
	const ages = [RECENT_MS, 1, RECENT_MS + 1, 2];
	host.publish(
		host.ledger(),
		ages.map((age, i) => ({ id: String(i), at: now - age })),
	);
	const events: string[] = [];
	await admit({ load: 3, memory: 1 }, testHost(directory, { now, load: 0, memory: Infinity }, events), signal);
	// Two recent admissions plus load 0 stays under 3, so this one starts at once.
	expect(events).toEqual([]);
	expect(host.ledger().admissions.map(({ id }) => id)).toEqual(["1", "3", expect.any(String)]);
});

test("a backward clock step dates future admissions now, and they expire RECENT_MS later", async () => {
	const directory = tempDir();
	const state = { now: RECENT_MS, load: 0, memory: Infinity };
	const host = testHost(directory, state);
	// Admitted just before the clock stepped back by ten minutes.
	host.publish(host.ledger(), [{ id: "before", at: state.now + 10 * RECENT_MS }]);
	const events: string[] = [];
	await admit({ load: 1, memory: 1 }, testHost(directory, state, events), signal);
	// It still spaces the next admission, from the step rather than from the future.
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
	expect(host.ledger().admissions).toEqual([
		{ id: "before", at: RECENT_MS },
		{ id: expect.any(String), at: RECENT_MS + SETTLE_MS, ...me },
	]);
	state.now += RECENT_MS + SETTLE_MS;
	events.length = 0;
	await admit({ load: 1, memory: 1 }, testHost(directory, state, events), signal);
	expect(events).toEqual([]);
});

test("a forward clock step forgets at most the last RECENT_MS of admissions", async () => {
	const directory = tempDir();
	const state = { now: 0, load: 0, memory: Infinity };
	const limits = { load: 1, memory: 1 };
	await admit(limits, testHost(directory, state), signal);
	state.now += 10 * RECENT_MS;
	const events: string[] = [];
	// The step expires the earlier admission early, so this one starts at once…
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([]);
	// …but admissions after the step count and space as usual.
	await admit(limits, testHost(directory, state, events), signal);
	expect(events).toEqual([`sleep ${SETTLE_MS}`]);
});

test("concurrent processes never admit past the headroom, and admit every caller", async () => {
	const directory = tempDir();
	const ledger = join(directory, "ledger");
	const go = join(directory, "go");
	const gate = fileURLToPath(new URL("../packages/cli/src/gate.ts", import.meta.url));
	// Each caller waits for the others, then races for one of 4 CPUs' headroom. Their shared clock
	// runs 20 times faster from the start, so spacing the other 8 takes seconds rather than a minute.
	// The last version a caller publishes ends with its own admission row. Each caller reports that
	// row, the ID `admit` returned, and its PID, so a duplicate names which callers shared an ID.
	const script = `
		const { existsSync, readFileSync } = await import("node:fs");
		const { admit, fileHost } = await import(${JSON.stringify(gate)});
		console.log("ready");
		while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 2));
		const start = Number(readFileSync(${JSON.stringify(go)}, "utf8"));
		const file = fileHost(${JSON.stringify(ledger)}, () => start + (Date.now() - start) * 20);
		let admission;
		const host = {
			...file,
			load: () => 0,
			memory: () => Infinity,
			publish: (base, admissions) => file.publish(base, admissions) && Boolean((admission = admissions.at(-1))),
			sleep: (ms, signal) => file.sleep(ms / 20, signal),
		};
		const { id } = await admit({ load: 4, memory: 1 }, host, new AbortController().signal);
		console.log(JSON.stringify({ pid: process.pid, id, admission }));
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
	writeFileSync(`${go}.tmp`, String(Date.now()));
	renameSync(`${go}.tmp`, go);
	const results = await Promise.all(callers.map(({ exited }) => exited));
	expect(results.map(({ code }) => code)).toEqual(Array(12).fill(0));
	const reports: { pid: number; id: string; admission: { id: string; at: number } }[] = results.map(({ stdout }) =>
		JSON.parse(stdout.split("\n")[1]),
	);
	const evidence = reports.map(({ pid, id, admission }) => `pid ${pid}: admit ${id}, row ${admission.id}`).join("\n");
	expect(new Set(reports.map(({ id }) => id)).size, `duplicate admission IDs:\n${evidence}`).toBe(12);
	expect(
		reports.map(({ admission }) => admission.id),
		`admission rows differ from admit's IDs:\n${evidence}`,
	).toEqual(reports.map(({ id }) => id));
	const admissions = reports.map(({ admission }) => admission).sort((a, b) => a.at - b.at);
	// However slowly the callers arrive, one that finds 4 admissions from the last RECENT_MS
	// comes SETTLE_MS after the previous one.
	admissions.forEach(({ at }, i) => {
		const recent = admissions.slice(0, i).filter((previous) => previous.at > at - RECENT_MS);
		if (recent.length >= 4) expect(at - admissions[i - 1].at).toBeGreaterThanOrEqual(SETTLE_MS);
	});
	// The ledger holds only those admissions, up to the last.
	const recorded = fileHost(ledger).ledger().admissions;
	expect(admissions).toEqual(expect.arrayContaining(recorded));
	expect(recorded).toContainEqual(admissions.at(-1));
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
	// Inactive file cache inside the budget is reclaimable, so it counts as available.
	writeFileSync(join(container, "memory.stat"), `active_file 1\n${cache} ${6 * GiB}\nanon 2\n`);
	expect(linuxMemory({ proc, cgroups })).toEqual({ total: 8 * GiB, available: 6 * GiB + GiB / 4 });
	writeFileSync(join(container, "memory.stat"), `${cache} 0\n`);
	writeFileSync(join(container, usage), String(9 * GiB));
	expect(linuxMemory({ proc, cgroups }).available).toBe(0);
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
	// Its inactive file cache is reclaimable, so it counts as free.
	writeFileSync(join(slice, "memory.stat"), `inactive_file ${10 * GiB}\n`);
	expect(linuxMemory({ proc, cgroups, uid: 1000, show: noSlice }).available).toBe(12 * GiB);
	writeFileSync(join(slice, "memory.stat"), "inactive_file 0\n");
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
	// A caller outside any user manager, or a command no scope runs, asks nothing.
	expect(linuxMemory({ proc, cgroups, show: noSlice }).total).toBe(64 * GiB);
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
	const gate = fileURLToPath(new URL("../packages/cli/src/gate.ts", import.meta.url));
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

test("cancelling a waiting caller rejects admission", async () => {
	const controller = new AbortController();
	const file = fileHost(tempDir());
	// A build still runs, so the load is the gate's to wait out.
	file.publish(file.ledger(), [{ id: "build", at: 0, ...me }]);
	const busy: Host = {
		...file,
		load: () => 9,
		sleep: async () => controller.abort(new Error("cancelled")),
	};
	await expect(admit({ load: 1, memory: 1 }, busy, controller.signal)).rejects.toThrow("cancelled");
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
	const unit = "quest-worktree-0f18849e-1c60-4b6e-9d2a-7a1c2b3d4e5f.scope";
	const terminal = cgroup("app-terminal-42.scope");
	const worktree = cgroup(unit);
	const gated = cgroup("quest-gate-0f18849e-1c60-4b6e-9d2a-7a1c2b3d4e5f.scope");
	// A gate's child cgroup, and one a gate inside it made, stay in the scope.
	const child = cgroup(`${unit}/quest-gate-1a2b/quest-gate-3c4d`);
	expect(questScope(worktree)).toEqual({ unit, group: `/sys/fs/cgroup${slice}/${unit}` });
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
	const beside = owner({}, worktree);
	expect([direct, inside]).not.toContain(beside.run);
	expect(beside.unit).toMatch(/^quest-gate-[0-9a-f-]+\.scope$/);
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
					: `fs.writeFileSync(${quote(ready + ".tmp")}, String(process.pid));
					fs.renameSync(${quote(ready + ".tmp")}, ${quote(ready)});`;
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

const bin = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
// Bun reads the checkout's config only from its working directory, which Just changes.
const config = `--config=${fileURLToPath(new URL("../bunfig.toml", import.meta.url))}`;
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
		const command = [
			"/bin/sh",
			"-c",
			`trap '' TERM; sleep 1000 & echo $! > ${quote(pid)}; : > ${quote(ready)}; wait`,
		];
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
	const gate = fileURLToPath(new URL("../packages/cli/src/gate.ts", import.meta.url));
	const interrupt = fileURLToPath(new URL("../packages/cli/src/interrupt.ts", import.meta.url));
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

	test("reports its CPU use to the gate until it ends, and in all once it ends", async () => {
		const host = fileHost(tempDir());
		const unit = `quest-gate-${randomUUID()}.scope`;
		const done = join(tempDir(), "done");
		const spin = ["/bin/sh", "-c", `while [ ! -e ${quote(done)} ]; do :; done`];
		const owned = scope(unit);
		expect(owned.group()).toBeUndefined();
		const result = owned(spin, process.env, cancellation().cancel);
		let group: string | undefined;
		await until(() => (group = owned.group()) !== undefined);
		// The handshake's cgroup is the one systemd names for the scope.
		expect(group).toBe(scopeGroup(unit));
		let seen = 0;
		await until(() => (seen = host.usage(group!) ?? 0) > 0);
		// The shell holds memory, which its scope's cgroup reports.
		expect(host.accountsMemory()).toBe(memoryCgroups());
		if (host.accountsMemory()) expect(host.held(group!)).toBeGreaterThan(0);
		writeFileSync(done, "");
		expect(await result).toBe(0);
		expect(owned.cpu()).toBeGreaterThanOrEqual(Math.floor(seen / 1000));
		await until(() => host.usage(group!) === undefined);
		if (host.accountsMemory()) expect(host.held(group!)).toBeUndefined();
	});

	test("records its command's peak, which the command's next run reserves", async () => {
		stubEnv("QUEST_GATE_ADMITTED", undefined);
		stubEnv("QUEST_UNITS", undefined);
		const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
		const peaks = filePeaks(join(tempDir(), "peaks"));
		const command = ["/bin/sh", "-c", "exit 0"];
		expect(await gate(command, { host, peaks })).toBe(0);
		const peak = peaks.read({ command, cwd: process.cwd(), units: undefined });
		// A kernel without `memory.peak` (before Linux 5.19) leaves the command cold.
		if (peak === undefined) return;
		expect(peak).toBeGreaterThan(0);
		expect(await gate(command, { host, peaks })).toBe(0);
		expect(host.ledger().admissions.at(-1)?.reserve).toBe(reservation(hostLimits().memory, usableMemory(), peak));
	});

	test("keeps a successful command's exit status when its CPU cannot be read", async () => {
		const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const result = await measuredRun(
				`quest-gate-${randomUUID()}.scope`,
				process.cwd(),
				["/bin/sh", "-c", "exit 0"],
				{
					cancel: cancellation().cancel,
					within: null,
					usage: () => {
						throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
					},
				},
			);
			expect(result).toEqual({ status: 0, cpu: null });
			expect(warn.mock.calls.map(([text]) => String(text)).join("")).toMatch(
				/cannot read the CPU .* used: .*EACCES/,
			);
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
			new Error(
				`the systemd user manager did not start ${unit} within 60 seconds; see \`systemctl --user list-jobs\``,
			),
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
	const gate = fileURLToPath(new URL("../packages/cli/src/gate.ts", import.meta.url));
	writeFileSync(
		script,
		`import { spawnSync } from "node:child_process";
		import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
			report = { kind, status, path, binds, stopped, removed: !existsSync("/sys/fs/cgroup" + path) };
		}
		writeFileSync(${JSON.stringify(result)}, JSON.stringify(report));`,
	);
	const env = { ...process.env };
	delete env.QUEST_GATE_ADMITTED;
	expect(await launch([process.execPath, script], env)).toBe(0);
	return JSON.parse(readFileSync(result, "utf8"));
}

describe.if(process.platform === "linux")("a gate inside a Quest scope", () => {
	test("runs its command in a background scope beside the enclosing one", async () => {
		const report = await insideScope((command, env) => scoped(command, env, cancellation().cancel), true);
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
		const command = [
			"/bin/sh",
			"-c",
			`trap '' TERM; sleep 1000 & echo $! > ${quote(pid)}; : > ${quote(ready)}; wait`,
		];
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
		const gate = fileURLToPath(new URL("../packages/cli/src/gate.ts", import.meta.url));
		const interrupt = fileURLToPath(new URL("../packages/cli/src/interrupt.ts", import.meta.url));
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
		const host: Host = { ...fileHost(tempDir()), load: () => 0, memory: () => (waited ? Infinity : 0) };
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
		expect(await gate(spin, { host: { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity } })).toBe(0);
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

test.each([true, false])("outer gates record manual command resources only with hostMetrics=%s", async (enabled) => {
	const { home, logs } = hostMetricsConfig(enabled);
	const output = join(home, "unit.json");
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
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
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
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
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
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
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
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
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
	// The refused write is only a warning: host metrics never change the command's outcome.
	const warnings = spyOn(process.stderr, "write").mockImplementation(() => true);
	expect(await gate(["true"], { host, metricsOut: record })).toBe(0);
	expect(warnings.mock.calls.some(([text]) => /host metrics: .*EEXIST/.test(String(text)))).toBe(true);
	warnings.mockRestore();
	expect(readFileSync(record, "utf8")).toBe('{"previous":true}\n');
});

test("automatic metrics errors preserve the command's outcome", async () => {
	const { home, logs } = hostMetricsConfig(true);
	const host = { ...fileHost(tempDir()), load: () => 0, memory: () => Infinity };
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
