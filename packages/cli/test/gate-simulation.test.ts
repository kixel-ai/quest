// The gate's schedule over hours of a busy host's work, one second at a time: that it never promises more than the host
// has, keeps light commands quick, and never lets a stream of them hold back a heavy one.

import { expect, test } from "bun:test";
import { type Host, LIGHT_CPUS, LIGHT_MEMORY, schedule } from "../src/ci/gate";
import { commands, type Lease, occupies } from "../src/ci/lease-ledger";
import { GiB, lease, testHost } from "./gate-shared";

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
 * each waited. Waiting commands poll in a random order each second. Unless `measured`, no lease tells what its command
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
	let seq = 0;
	let now = 0;
	const holds = new Map<Lease, number>();
	const used = () => running.reduce((sum, { own }) => sum + (holds.get(own) ?? 0), baseline * GiB);
	const host: Host = {
		...testHost({ idleFloor }),
		cpuBudget: Math.max(4, cpus),
		memory: () => ({ total, available: Math.max(0, total - used()) }),
	};
	for (; waited.size < jobs.length; now++) {
		if (now > 100_000) throw new Error(`${queued.length} commands never started`);
		running = running.filter(({ until }) => until > now);
		for (const { job, own, until } of running) {
			const grown = Math.min(1, (2 * (now - (until - job.seconds))) / job.seconds);
			holds.set(own, Math.min(own.predictedBytes, Math.round(job.memory * grown)));
			if (measured) own.currentRssBytes = holds.get(own)!;
		}
		while (arrivals[0] && arrivals[0].at <= now) {
			const job = arrivals.shift()!;
			// As the gate sizes it.
			const own = lease(++seq, {
				cpus: Math.min(job.cpus, host.cpuBudget),
				predictedBytes: Math.min(job.memory, total),
				light: job.light ?? false,
				priority: job.priority ?? false,
				createdAt: now * 1000,
			});
			queued.push({ job, own });
		}
		for (const waiter of [...queued].sort(() => next() - 0.5)) {
			const { job, own } = waiter;
			const leases = [...running, ...queued].map((each) => each.own);
			const { wait, ...start } = schedule(host, leases, own, now * 1000);
			if (wait !== undefined) continue;
			Object.assign(own, start, { state: "running", admittedAt: now * 1000 });
			queued = queued.filter((each) => each !== waiter);
			running.push({ job, own, until: now + job.seconds });
			waited.set(job, now - job.at);
			const held = commands(running.map((each) => each.own)).filter(occupies);
			// Priority commands pass the CPU budget, never the memory.
			if (!held.some(({ priority }) => priority))
				expect(held.reduce((sum, each) => sum + each.cpus, 0)).toBeLessThanOrEqual(host.cpuBudget);
			// One alone may start on less than it reserves, and nothing beside it.
			if (held.length > 1)
				expect(held.reduce((sum, each) => sum + each.predictedBytes, baseline * GiB)).toBeLessThanOrEqual(total);
		}
	}
	const waits = (which: (job: Job) => boolean) => jobs.filter(which).map((job) => waited.get(job)!);
	return { heavy: waits((job) => !job.light && !job.priority), light: waits((job) => job.light === true), waits };
}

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
