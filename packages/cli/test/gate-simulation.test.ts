// The gate's schedule over hours of a busy host's work, one arrival or completion at a time: that commands climbing to their peaks
// together never pass what the host has, that it keeps light commands quick, and never lets a stream of them hold back a heavy one.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fc from "fast-check";
import { admit, probe } from "../src/ci/admission";
import { COMMAND_CPUS, type Host, LIGHT_CPUS, LIGHT_MEMORY, RAMP_MS, SETTLE_MS, schedule, type Wait } from "../src/ci/gate";
import { commands, type Decide, type Lease, occupies, PENDING_MS } from "../src/ci/lease-ledger";
import { MemoryProfile } from "../src/ci/memory-profile";
import { leasedWorkers } from "../src/ci/test-workers";
import { tempDir } from "./fixture";
import { GiB, lease, request, testHost, testLedger } from "./gate-shared";

// The reference host keeps a list in arrival order. It has one inherited child per running build,
// eight CPU slots, no priority, and a single shared build profile. Independently derive each start
// and agent claim, including what RSS is already missing from available memory.
const event = fc.record({
	// Weighted so that hosts fill up and commands outlive their ramps.
	action: fc.oneof(
		{ weight: 6, arbitrary: fc.constant("enqueue" as const) },
		{ weight: 3, arbitrary: fc.constantFrom("poll" as const, "step" as const) },
		{
			weight: 6,
			arbitrary: fc.constantFrom(
				"nested" as const,
				"claim" as const,
				"measure" as const,
				"finish" as const,
				"SIGKILL" as const,
				"psi" as const,
			),
		},
	),
	index: fc.nat(),
	value: fc.integer({ min: 1, max: 18 }),
});

interface Build {
	id: string;
	parent?: string;
	start?: number;
	at: number;
	memory: number;
	rss: number;
}

test("joint ledger, profile, pressure and admission transitions match a reservation model", async () => {
	// Use a real dead PID for crash transitions without spawning a process per generated event.
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
	const exited = once(child, "exit");
	child.kill("SIGKILL");
	await exited;
	const deadPid = child.pid!;
	const total = 72 * GiB;
	const need = 4 * GiB;
	const slots = 8;
	/** Events at which room was kept for only a share of some command's growth. */
	let shared = 0;
	await fc.assert(
		fc.asyncProperty(fc.array(event, { minLength: 40, maxLength: 80 }), async (events) => {
			const state = tempDir();
			let now = PENDING_MS * 10;
			const ledger = testLedger(() => now, state);
			const profile = new MemoryProfile({ XDG_STATE_HOME: state }, state, ["build"], "task", "local");
			ledger.leases();
			const db = new Database(ledger.path);
			const builds: Build[] = [];
			const agents = new Map<string, number>();
			const peaks: number[] = [];
			let psi = 0;
			const running = () => builds.filter((b) => b.start !== undefined && !b.parent);
			const queued = () => builds.filter((b) => b.start === undefined);
			const nested = (root: Build) => builds.find((b) => b.parent === root.id);
			const available = () => total - running().reduce((sum, b) => sum + b.rss, 0);
			// Each keeps a quarter of its growth. Those climbing, and the four largest others, keep the other three too.
			const remaining = () => {
				const grows = running().map((b) => {
					const bytes = Math.max(0, Math.max(b.memory, nested(b)?.memory ?? 0) - b.rss);
					return { bytes, climbs: now < Math.max(b.start!, nested(b)?.start ?? 0) + 600_000 };
				});
				const late = grows.filter(({ climbs }) => !climbs).sort((a, b) => a.bytes - b.bytes);
				const small = late.slice(0, Math.max(0, late.length - 4)).reduce((sum, { bytes }) => sum + bytes, 0);
				if (small > 0) shared++;
				return available() - grows.reduce((sum, { bytes }) => sum + bytes, 0) + Math.floor((small * 3) / 4);
			};
			const host: Host = {
				cpuBudget: 4 * slots,
				idleFloor: true,
				memory: () => ({ total, available: available() }),
				pressure: () => ({ avg10: psi === 1 || psi === 2 ? 50 : 0, avg60: psi === 2 || psi === 3 ? 20 : 0 }),
				memoryPressure: () => (psi === 4 ? { avg10: 30, avg60: 0 } : null),
			};
			const deps = { host, ledger, notice() {} };
			const decide: Decide<Wait> = (leases, own, time) => schedule(host, leases, own, time);
			const recent = () => running().some((b) => Math.abs(now - b.start!) < SETTLE_MS);
			const fits = (ahead: Build[], memory: number) => {
				if (psi === 4) return false;
				if (!running().length && !ahead.length) return available() >= need;
				return (
					running().length + ahead.length < slots &&
					remaining() >= ahead.reduce((sum, b) => sum + b.memory, memory) &&
					(psi === 0 || (psi === 3 && !ahead.length && !recent()))
				);
			};
			try {
				for (const { action, index, value } of events) {
					const pick = <T>(items: T[]) => items[index % items.length];
					const root = pick(running());
					const waiting = queued();
					const share = [...agents.values()].reduce((sum, at) => sum + 1 - Math.abs(now - at) / PENDING_MS, 0);
					const freeSlots = Math.max(0, slots - running().length);
					const queuedMemory = Math.min(
						Math.max(0, remaining()),
						waiting.slice(0, freeSlots).reduce((sum, b) => sum + b.memory, 0),
					);
					const headroom = remaining() - queuedMemory - Math.round(share * need);
					const settling = waiting.length > 1 || (waiting.length === 1 && recent());
					const ready =
						headroom >= need &&
						psi !== 4 &&
						psi !== 2 &&
						!(psi === 3 && settling) &&
						4 * (running().length + waiting.length) + Math.round(share * 4) < 4 * slots &&
						waiting.every((b) => now - b.at < SETTLE_MS);
					const snapshot = probe(deps);
					expect(snapshot.ready).toBe(ready);
					expect(snapshot.memory.headroom).toBe(headroom);
					expect(snapshot.pending).toBe(agents.size);
					switch (action) {
						case "enqueue":
						case "nested": {
							const parent = action === "nested" && root && !nested(root) ? root.id : undefined;
							const prediction = profile.prediction(total);
							const ordered = [...peaks].sort((a, b) => b - a);
							expect(prediction).toBe(Math.min(total, Math.ceil((ordered[Math.floor(peaks.length / 10)] ?? 0) * 1.1)));
							const memory = parent ? value * GiB : Math.max(need, prediction);
							const starts = !!parent || fits(waiting, memory);
							const { id, wait } = ledger.enqueue(
								request({ parentId: parent ?? null, predictedBytes: memory }),
								decide,
							);
							expect(wait === undefined).toBe(starts);
							builds.push({ id, parent, at: now, start: starts ? now : undefined, memory, rss: 0 });
							break;
						}
						case "poll": {
							const b = pick(waiting);
							if (!b) break;
							const starts = fits(waiting.slice(0, waiting.indexOf(b)), b.memory);
							expect(ledger.poll(b.id, decide) === undefined).toBe(starts);
							if (starts) b.start = now;
							break;
						}
						case "claim": {
							const claimed = await admit(deps, new AbortController().signal, { tryOnly: true });
							expect(!!claimed).toBe(ready);
							if (claimed) agents.set(claimed, now);
							break;
						}
						case "measure":
							if (root) {
								root.rss = Math.min(value * GiB, available() + root.rss);
								ledger.measure(root.id, root.rss);
							}
							break;
						case "finish":
						case "SIGKILL": {
							const b = pick(builds);
							if (!b) break;
							const child = nested(b);
							if (child) child.parent = undefined;
							builds.splice(builds.indexOf(b), 1);
							if (action === "SIGKILL") db.query("UPDATE leases SET pid = ? WHERE id = ?").run(deadPid, b.id);
							else {
								if (b.start !== undefined && !b.parent && !child && b.rss) {
									profile.record(b.rss, 0, need);
									peaks.push(b.rss);
									if (peaks.length > 20) peaks.shift();
								}
								ledger.release(b.id);
							}
							break;
						}
						case "step":
							now += (value - 5) * SETTLE_MS * 6;
							for (const [id, at] of agents) if (Math.abs(at - now) >= PENDING_MS) agents.delete(id);
							break;
						case "psi":
							psi = value % 5;
					}
					const rows = ledger.leases();
					expect(rows.every((row, i) => !i || row.seq > rows[i - 1]!.seq)).toBe(true);
					expect(rows.filter((row) => row.kind === "command").map((row) => [row.id, row.admittedAt])).toEqual(
						builds.map((b) => [b.id, b.start ?? null]),
					);
				}
			} finally {
				db.close();
				ledger.close();
				profile.close();
			}
		}),
		{ seed: 3060, numRuns: 60 },
	);
	expect(shared).toBeGreaterThan(100);
});

interface Job {
	at: number;
	seconds: number;
	/** What it grows to over the first half of its run, and declares. */
	cpus: number;
	memory: number;
	light?: boolean;
	priority?: boolean;
}

/** A seeded generator of numbers from 0 to 1 (mulberry32). */
function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

const light = (at: number): Job => ({ at, seconds: 15, cpus: LIGHT_CPUS, memory: LIGHT_MEMORY, light: true });
const heavy = (at: number, seconds = 300, cpus = 12, memory = 20 * GiB): Job => ({ at, seconds, cpus, memory });

/**
 * Run `jobs` on a host with these CPUs and gigabytes, of which `baseline` are used by other work, and return how long
 * each waited. Waiters poll in a random order at each event. Between events
 * rising RSS can only leave headroom unchanged or reduce it. Unless `measured`, no lease tells what its command
 * holds, as where nothing reads a scope.
 */
function simulate(
	jobs: Job[],
	{ cpus = 32, memory = 64, baseline = 0, idleFloor = true, measured = true, seed = 1 } = {},
) {
	const next = random(seed);
	const total = memory * GiB;
	const waited = new Map<Job, number>();
	let running: { job: Job; own: Lease; until: number }[] = [];
	let queued: { job: Job; own: Lease }[] = [];
	const arrivals = [...jobs].sort((a, b) => a.at - b.at);
	const ledger = testLedger(() => now * 1000);
	let now = 0;
	const holds = new Map<Lease, number>();
	const used = () => running.reduce((sum, { own }) => sum + (holds.get(own) ?? 0), baseline * GiB);
	const host: Host = {
		...testHost({ idleFloor }),
		cpuBudget: Math.max(4, cpus),
		memory: () => ({ total, available: Math.max(0, total - used()) }),
	};
	while (waited.size < jobs.length) {
		for (const { own, until } of running) if (until <= now) ledger.release(own.id);
		if (now > 100_000) throw new Error(`${queued.length} commands never started`);
		running = running.filter(({ until }) => until > now);
		for (const { job, own, until } of running) {
			const grown = Math.min(1, (2 * (now - (until - job.seconds))) / job.seconds);
			holds.set(own, Math.min(own.predictedBytes, Math.round(job.memory * grown)));
			if (measured) ledger.measure(own.id, holds.get(own)!);
		}
		while (arrivals[0] && arrivals[0].at <= now) {
			const job = arrivals.shift()!;
			// As the gate sizes it.
			const { id } = ledger.enqueue(
				request({
					cpus: Math.min(job.cpus, host.cpuBudget),
					predictedBytes: Math.min(job.memory, total),
					light: job.light ?? false,
					priority: job.priority ?? false,
				}),
				() => ({ wait: true }),
			);
			queued.push({ job, own: ledger.leases().find((row) => row.id === id)! });
		}
		// Every blocked poll sees the same committed rows. Reuse that snapshot until a start changes it.
		let snapshot = ledger.leases();
		for (const waiter of [...queued].sort(() => next() - 0.5)) {
			const { job, own } = waiter;
			if (schedule(host, snapshot, own, now * 1000).wait) continue;
			expect(ledger.poll<Wait>(own.id, (leases, row, time) => schedule(host, leases, row, time))).toBeUndefined();
			snapshot = ledger.leases();
			queued = queued.filter((each) => each !== waiter);
			running.push({ job, own, until: now + job.seconds });
			waited.set(job, now - job.at);
			const held = commands(snapshot).filter(occupies);
			// Priority commands pass the CPU budget, never the memory.
			if (!held.some(({ priority }) => priority))
				expect(held.reduce((sum, each) => sum + each.cpus, 0)).toBeLessThanOrEqual(host.cpuBudget);
			// One alone may start on less than it reserves, and nothing beside it.
			if (held.length > 1)
				expect(held.reduce((sum, each) => sum + each.predictedBytes, baseline * GiB)).toBeLessThanOrEqual(total);
		}
		now = Math.min(arrivals[0]?.at ?? Infinity, ...running.map(({ until }) => until));
	}
	ledger.close();
	const waits = (which: (job: Job) => boolean) => jobs.filter(which).map((job) => waited.get(job)!);
	return { heavy: waits((job) => !job.light && !job.priority), light: waits((job) => job.light === true), waits };
}

test("commands that peak within their ramp never pass the host's memory, however many climb together", () => {
	// `simulate` checks each start, and a command climbs over the first half of its run.
	const job = fc.record({
		at: fc.integer({ min: 0, max: 900 }),
		seconds: fc.integer({ min: 30, max: (2 * RAMP_MS) / 1000 }),
		cpus: fc.integer({ min: 1, max: 8 }),
		memory: fc.integer({ min: 2, max: 24 }).map((size) => size * GiB),
	});
	fc.assert(
		fc.property(fc.array(job, { minLength: 8, maxLength: 24 }), fc.nat(), (jobs, seed) => {
			simulate(jobs, { cpus: 32, memory: 60, baseline: 6, seed });
			// The same builds, started as one.
			simulate(
				jobs.map(() => ({ ...jobs[0]!, at: 0 })),
				{ cpus: 32, memory: 60, baseline: 6, seed },
			);
		}),
		{ seed: 3212, numRuns: 60 },
	);
});

/** A light command every `gap` seconds until `end`. */
const stream = (end: number, gap: number) => Array.from({ length: Math.floor(end / gap) }, (_, i) => light(i * gap));

test.each([
	["128 CPUs and 256 GiB", { cpus: 128, memory: 256 }],
	["32 CPUs and 60 GiB", { cpus: 32, memory: 60, baseline: 6 }],
] as const)("on %s, light commands stay quick beside a backlog of heavy ones", (_, host) => {
	for (const seed of [1, 2, 3]) {
		const backlog = Array.from({ length: 24 }, (_, i) => heavy(i * 5));
		const { light, heavy: builds } = simulate([...backlog, ...stream(3000, 10)], { ...host, seed });
		// Two at once pass those waiting, each for 15 seconds, so one waits at most for one of those to end, or for
		// the few it cannot pass as the next heavy one starts.
		expect(Math.max(...light)).toBeLessThanOrEqual(30);
		// The heavy ones run as many at a time as fit, delayed by no more than the light ones already running each time.
		const fits = Math.min(
			Math.floor(host.cpus / 12),
			Math.floor((host.memory - ("baseline" in host ? host.baseline : 0)) / 20),
		);
		expect(Math.max(...builds)).toBeLessThanOrEqual(Math.ceil(24 / fits) * (300 + 15));
	}
});

/** Run one queue in admission order against a fixed set of other owners, stopping at the first wait.
 * Nothing completes or arrives mid-wave, so even the unreserved workers must fit together. */
function wave(
	cpuBudget: number,
	requests: (number | null)[],
	others: Lease[] = [],
	callerCpus = cpuBudget,
	priority = false,
) {
	const host = { ...testHost(), cpuBudget };
	const leases = [...others];
	const ready = requests.map((cpus, i) => ({
		task: { cpus, run: "", workspace: null },
		cpus: Math.min(cpus ?? COMMAND_CPUS, cpuBudget),
		weight: cpus ?? (i % 2 ? 20 : 4),
		backfill: false,
	}));
	const admitted: typeof ready = [];
	const counts: number[] = [];
	for (let next = ready.shift(); next; next = ready.shift()) {
		const own = lease(leases.length + 1, { pid: process.pid, cpus: next.cpus, priority });
		leases.push(own);
		const verdict = schedule(host, leases, own, 0);
		if (verdict.wait) break;
		own.state = "running";
		admitted.push(next);
		const workers = leasedWorkers(next, admitted, ready, callerCpus, { grantedCpus: own.cpus, cpuBudget, leases });
		const running = leases.reduce((n, each) => n + each.cpus, 0);
		const floor = Math.min(callerCpus, Math.max(1, Math.floor((own.cpus * cpuBudget) / Math.max(cpuBudget, running))));
		expect(workers).toBeGreaterThanOrEqual(floor);
		if (next.task.cpus !== null || running > cpuBudget) expect(workers).toBe(floor);
		counts.push(workers);
	}
	const external = others.reduce((n, each) => n + each.cpus, 0);
	if (external + admitted.reduce((n, each) => n + each.cpus, 0) <= cpuBudget)
		expect(counts.reduce((n, workers) => n + workers, external)).toBeLessThanOrEqual(cpuBudget);
	return counts;
}

const siblings = (count: number) =>
	Array.from({ length: count }, (_, i) => lease(i + 1, { admittedAt: 0, pid: process.pid + i + 1 }));

test.each([4, 8, 16, 32, 128])("one launch wave respects grants and scales overcommit on %d CPUs", (budget) => {
	const next = random(budget);
	for (let i = 0; i < 100; i++) {
		const owners = Math.floor(next() * (budget / COMMAND_CPUS));
		const requests = Array.from({ length: 24 }, () => (next() < 0.6 ? null : 1 + Math.floor(next() * 16)));
		wave(budget, requests, siblings(owners), budget === 4 ? 2 : budget, i % 2 === 1);
	}
});

test("only batches that fit share workers, in queue order", () => {
	const backlog = Array<null>(24).fill(null);
	expect(wave(16, backlog)).toEqual([4, 4, 4, 4]);
	expect(wave(128, [8, ...backlog], siblings(12))).toEqual([8, ...Array(18).fill(4)]);
	expect(wave(16, [null, 8])).toEqual([8, 8]);
	expect(wave(16, [8, null])).toEqual([8, 8]);
	expect(wave(16, [null, 16, null])).toEqual([16]);
	expect(wave(8, [20, null])).toEqual([8]);
	expect(wave(4, [null], [], 2)).toEqual([2]);
	expect(wave(128, [null], siblings(15), 4)).toEqual([4]);
});

test("non-light owners share surplus once per host and PID, but all their leases reserve CPUs", () => {
	const distinct = siblings(3);
	expect(wave(32, [null], distinct)).toEqual([8]);
	const same = distinct.map((each) => ({ ...each, pid: process.pid + 1 }));
	expect(wave(32, [null], same)).toEqual([16]);
	expect(
		wave(
			32,
			[null],
			same.map((each, i) => ({ ...each, host: String(i) })),
		),
	).toEqual([8]);
	expect(
		wave(
			32,
			[null],
			distinct.map((each) => ({ ...each, light: true, cpus: 1 })),
		),
	).toEqual([29]);
});

test("concurrent same-process admissions do not double-subtract CPUs, and backfilled JS suites stay at 1 worker when a heavy waiter fits without backfills", () => {
	// Concurrent light + heavy admissions on an 8-CPU host: both already committed `running` leases in SQLite before
	// `quick`'s admitted() callback runs, while `build` is still in `ready` (state.waiting).
	const quick = { task: { cpus: null, run: "bun test", workspace: "js" as const }, cpus: 1, weight: 1, backfill: true };
	const build = { task: { cpus: 4, run: "cargo test", workspace: null }, cpus: 4, weight: 4, backfill: false };
	const bothRunning = [
		lease(1, { admittedAt: 0, pid: process.pid, cpus: 1, light: true }),
		lease(2, { admittedAt: 0, pid: process.pid, cpus: 4 }),
	];
	// 8 - 1 (quick) - 4 (build) = 3 surplus -> quick gets 1 + 3 = 4, build gets 4 (total 8 <= 8, never 8 + 4 = 12).
	expect(
		leasedWorkers(quick, [quick], [build], 8, { grantedCpus: 1, cpuBudget: 8, backfilled: false, leases: bothRunning }),
	).toBe(4);

	// 8-CPU host with an external 4-CPU steady build running and a 4-CPU / 20-GiB build waiting on memory:
	// after the 1-CPU JS backfill starts, only 3 CPUs remain, but without backfills the 4-CPU waiter fits (8 - 4 = 4),
	// so the backfilled quick JS suite stays at 1 worker instead of taking 4.
	const memBound = [
		lease(1, { admittedAt: 0, pid: process.pid + 1, cpus: 4 }),
		lease(2, { cpus: 4, predictedBytes: 20 * GiB }),
		lease(3, { admittedAt: 0, pid: process.pid, cpus: 1, light: true, backfilled: true }),
	];
	expect(
		leasedWorkers(quick, [quick], [], 8, { grantedCpus: 1, cpuBudget: 8, backfilled: true, leases: memBound }),
	).toBe(1);
});

test("on 24 CPUs that heavy commands fill, light ones wait only for a turn, and heavy ones keep theirs", () => {
	const backlog = Array.from({ length: 8 }, (_, i) => heavy(i * 5));
	const { light, heavy: builds } = simulate([...backlog, ...stream(1200, 10)], { cpus: 24, memory: 64 });
	// Two heavy ones at a time.
	expect(Math.max(...builds)).toBeLessThanOrEqual(4 * (300 + 15));
	expect(Math.max(...light)).toBeLessThanOrEqual(4 * (300 + 15));
});

test.each([
	["more CPUs than the host has", heavy(20, 60, 12, 4 * GiB), { cpus: 8, memory: 64 }],
	["more memory than the host has", heavy(20, 60, 4, 20 * GiB), { cpus: 32, memory: 16, baseline: 5 }],

	[
		"more memory than is free where an idle host has no floor",
		heavy(20, 60, 4, 8 * GiB),
		{ cpus: 32, memory: 16, baseline: 11, idleFloor: false },
	],
] as const)("a command that needs %s starts despite an endless stream of light ones", (_, needy, host) => {
	const first = heavy(0, 60, 4, 4 * GiB);
	const { waits } = simulate([first, needy, ...stream(3000, 4)], host);
	// The one before it ends 40 seconds in, and the light ones that started by then within 15 more.
	const [waited] = waits((job) => job === needy);
	expect(waited).toBeLessThanOrEqual(40 + 2 * 15);
});

test("light ones hold back no command where nothing measures what they hold", () => {
	// 4.5 GiB free: room for the 4 GiB one alone, but not beside even one light one.
	const needy = heavy(20, 60, 4, 4 * GiB);
	// Of different lengths, or two would end at once and leave it a gap by chance.
	const lights = stream(3000, 4).map((job, i) => ({ ...job, seconds: 10 + ((i * 7) % 9) }));
	const { waits } = simulate([heavy(0, 60, 4, GiB), needy, ...lights], {
		memory: 16,
		baseline: 11.5,
		measured: false,
	});
	expect(waits((job) => job === needy)[0]).toBeLessThanOrEqual(40 + 2 * 18);
});

test("priority commands start on the first free memory, ahead of light and heavy ones", () => {
	const urgent: Job = { at: 100, seconds: 60, cpus: 4, memory: 4 * GiB, priority: true };
	const backlog = Array.from({ length: 6 }, (_, i) => heavy(i * 5));
	const roomy = simulate([...backlog, urgent, ...stream(300, 10)], { cpus: 12, memory: 64 });
	expect(roomy.waits((job) => job === urgent)).toEqual([0]);
	// With the memory taken, it waits for the first heavy one to end, and nothing passes it.
	const tight = simulate([...backlog, urgent, ...stream(300, 10)], { cpus: 64, memory: 43 });
	expect(tight.waits((job) => job === urgent)[0]).toBeLessThanOrEqual(200);
});
