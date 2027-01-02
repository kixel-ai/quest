// Which waiting command starts: CPUs, memory, priority, and what the host reports of each. lease-ledger.test.ts covers
// where they wait.

import { afterEach, expect, test, vi } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admission } from "../src/ci/admission";
import {
	admissionBackoff,
	admit,
	backfillLimit,
	COMMAND_CPUS,
	COMMAND_MEMORY,
	cgroupMemory,
	cgroupMemoryPressure,
	commandName,
	darwinMemory,
	darwinPressure,
	type Host,
	LIGHT_CPUS,
	LIGHT_MEMORY,
	linuxCpuTicks,
	linuxMemory,
	linuxPressure,
	measuredPressure,
	type Pressure,
	RAMP_MS,
	SETTLE_MS,
	saturated,
	schedule,
	thisHost,
	type Wait,
} from "../src/ci/gate";
import type { Lease } from "../src/ci/lease-ledger";
import { hostProbeOutput } from "../src/ci/probe";
import { main } from "../src/main";
import { REVIEWS } from "../src/review/models";
import { scopeMemory, stopScope } from "../src/sys/supervise";
import { described, tempDir } from "./fixture";
import {
	config,
	GiB,
	hold,
	ids,
	lease,
	quote,
	REFUSES,
	request,
	STALLED,
	testHost,
	testLedger,
	unwritable,
} from "./gate-shared";

afterEach(() => unstubAllEnvs());

const unwaited = () => ({ load: 0, memory: 0, queue: 0 });

test("admission backoff is short at the head, then grows with bounded jitter", () => {
	expect(admissionBackoff(0, () => 0)).toBe(250);
	expect(admissionBackoff(1, () => 1)).toBe(250);
	expect(admissionBackoff(2, () => 0)).toBe(375);
	expect(admissionBackoff(2, () => 1)).toBe(625);
	expect(admissionBackoff(100, () => 1)).toBe(2000);
});

/** What command `seq` of `leases` waits for, or undefined once it may start. */
const waits = (host: Host, leases: Lease[], seq: number, now = 0): Wait | undefined =>
	schedule(host, leases, leases.find((each) => each.seq === seq)!, now).wait;

/** The waiting commands of `leases` that may start now. */
const starts = (host: Host, leases: Lease[], now = 0) =>
	leases
		.filter(({ seq, state }) => state === "queued" && waits(host, leases, seq, now) === undefined)
		.map(({ seq }) => seq);

/** The least available memory that starts command `seq`, which a byte less leaves waiting for memory. */
function needs(host: ReturnType<typeof testHost>, leases: Lease[], seq: number, bytes: number, now = 0) {
	host.available = bytes;
	expect(waits(host, leases, seq, now)).toBeUndefined();
	host.available = bytes - 1;
	expect(waits(host, leases, seq, now)?.reason).toBe("memory");
}

const running = (fields: Partial<Lease> = {}) => ({ admittedAt: 0, ...fields });
const light = { light: true, cpus: LIGHT_CPUS, predictedBytes: LIGHT_MEMORY };

test("a command starts once its CPUs fit beside those running and ahead of it, in the order taken", () => {
	const host = testHost();
	const waiting = [1, 2, 3, 4].map((seq) => lease(seq));
	expect(starts(host, waiting)).toEqual([1, 2]);
	expect(waits(host, waiting, 4)).toEqual({ reason: "queue", ahead: 3, running: 0 });
	// A running command keeps its CPUs, whichever finishes first.
	const some = [lease(1, running()), lease(2, running()), lease(3), lease(4)];
	expect(waits(host, some, 3)).toEqual({ reason: "queue", ahead: 0, running: 2 });
	expect(waits(host, some.slice(1), 3)).toBeUndefined();
	// Declared CPUs count as declared, and a dead command's until it stops.
	expect(starts(host, [lease(1, { cpus: 5 }), lease(2, { cpus: 4 }), lease(3, { cpus: 1 })])).toEqual([1]);
	expect(waits(host, [lease(1, running({ cpus: 5, state: "reaping" })), lease(2)], 2)?.reason).toBe("queue");
	expect(thisHost.cpuBudget).toBeGreaterThanOrEqual(COMMAND_CPUS);
});

test("a command reserves its memory for its whole life, less what it already holds", () => {
	const host = testHost({ commands: 8 });
	needs(host, [lease(1)], 1, COMMAND_MEMORY);
	needs(host, [lease(1), lease(2), lease(3)], 3, 3 * COMMAND_MEMORY);
	// Later callers do not hold back earlier ones, except once they started.
	needs(host, [lease(1), lease(2)], 1, COMMAND_MEMORY);
	needs(host, [lease(1), lease(2, running())], 1, 2 * COMMAND_MEMORY);
	// An hour on, only what it holds, which shows in the host's available memory, comes off.
	const old = (currentRssBytes: number) => [
		lease(1, running({ admittedAt: -3_600_000, predictedBytes: 20 * GiB, currentRssBytes })),
		lease(2),
	];
	needs(host, old(0), 2, 24 * GiB);
	needs(host, old(15 * GiB), 2, 9 * GiB);
	needs(host, old(30 * GiB), 2, 4 * GiB);
	needs(host, [lease(1, { ...light, ...running() }), lease(2)], 2, LIGHT_MEMORY + COMMAND_MEMORY);
	// A small host asks for a quarter of its memory.
	const small: Host = { ...host, memory: () => ({ total: 2 * GiB, available: GiB / 2 }) };
	expect(waits(small, [lease(1)], 1)).toBeUndefined();
});

test("past their ramp, only the commands that may yet take the most keep room for a whole peak", () => {
	const host = testHost({ commands: 32 });
	// Four may yet take 16 GiB, and four 8 GiB.
	const builds = Array.from({ length: 8 }, (_, i) =>
		lease(i + 1, running({ predictedBytes: 20 * GiB, currentRssBytes: (i % 2 ? 12 : 4) * GiB })),
	);
	const line = [...builds, lease(9), lease(10)];
	const whole = 4 * 16 * GiB + 4 * 8 * GiB;
	const late = 4 * 16 * GiB + 4 * 2 * GiB;
	needs(host, line, 9, whole + COMMAND_MEMORY, RAMP_MS - 1);
	needs(host, line, 9, late + COMMAND_MEMORY, RAMP_MS);
	// Those waiting ahead keep all of theirs, as they have yet to climb.
	needs(host, line, 10, late + 2 * COMMAND_MEMORY, RAMP_MS);
	// So does one that started since, beside the largest four of the rest, and any while the clock reads before it did.
	const fresh = lease(8, running({ admittedAt: RAMP_MS, predictedBytes: 20 * GiB, currentRssBytes: 12 * GiB }));
	needs(host, [...builds.slice(0, 7), fresh, lease(9)], 9, late + 6 * GiB + COMMAND_MEMORY, RAMP_MS);
	needs(host, line, 9, whole + COMMAND_MEMORY, -2 * RAMP_MS);
	// Four or fewer keep what they would anyway.
	needs(host, [...builds.slice(0, 4), lease(9)], 9, 48 * GiB + COMMAND_MEMORY, RAMP_MS);
});

test("a command that starts on an old reservation climbs from then", () => {
	const host = testHost({ commands: 32 });
	const now = 2 * RAMP_MS;
	const outer = Array.from({ length: 5 }, (_, i) => lease(i + 1, running({ predictedBytes: 20 * GiB })));
	const nested = (admittedAt: number) =>
		lease(6, { admittedAt, parentId: outer[0]!.id, inheritsParent: true, predictedBytes: 30 * GiB });
	needs(host, [...outer, lease(7)], 7, 85 * GiB + COMMAND_MEMORY, now);
	needs(host, [...outer, nested(now), lease(7)], 7, 110 * GiB + COMMAND_MEMORY, now);
	needs(host, [...outer, nested(now - RAMP_MS), lease(7)], 7, 95 * GiB + COMMAND_MEMORY, now);
});

test("a nested command with a reservation of its own leaves the enclosing one's in place", () => {
	const host = testHost({ commands: 8 });
	const outer = (predictedBytes: number) => {
		const outer = lease(1, running({ predictedBytes }));
		const parentId = outer.id;
		return [outer, lease(2, running({ parentId, inheritsParent: true })), lease(3, running({ parentId })), lease(4)];
	};
	needs(host, outer(COMMAND_MEMORY), 4, 3 * COMMAND_MEMORY);
	needs(host, outer(16 * GiB), 4, 16 * GiB + 2 * COMMAND_MEMORY);
});

test("alone, a command that reserves more than is free starts on what one takes by default, then holds all of it", () => {
	for (const [total, available] of [
		[16 * GiB, 11 * GiB],
		[32 * GiB, 18 * GiB],
	] as const) {
		const host: Host = { ...testHost({ commands: 8 }), memory: () => ({ total, available }) };
		const predictedBytes = Math.min(20 * GiB, total);
		expect(waits(host, [lease(1, { predictedBytes })], 1)).toBeUndefined();
		const held = [lease(1, running({ predictedBytes })), lease(2)];
		expect(waits(host, held, 2)).toEqual({ reason: "memory", ahead: 0, running: 1 });
		// A command being reaped is still there.
		held[0]!.state = "reaping";
		expect(waits(host, [held[0]!, lease(2, { predictedBytes })], 2)?.reason).toBe("memory");
		const floor: Host = { ...host, memory: () => ({ total, available: 4 * GiB - 1 }) };
		expect(waits(floor, [lease(1, { predictedBytes })], 1)?.reason).toBe("memory");
	}
	// Likewise for CPUs.
	const host = testHost();
	expect(waits(host, [lease(1, { cpus: 12 })], 1)).toBeUndefined();
	expect(waits(host, [lease(1, running({ cpus: 12 })), lease(2, { cpus: 1 })], 2)?.reason).toBe("queue");
});

test("a priority caller passes the others and the CPUs, waiting only for memory beside the running commands", () => {
	const host = testHost({ commands: 1, available: 2 * COMMAND_MEMORY });
	const leases = [lease(1, running()), lease(2), lease(3), lease(4, { priority: true })];
	expect(waits(host, leases, 3)?.reason).toBe("queue");
	expect(waits(host, leases, 4)).toBeUndefined();
	host.available -= 1;
	expect(waits(host, leases, 4)).toEqual({ reason: "memory", ahead: 0, running: 1 });
	// Waiting, it is ahead of the earlier others; started, its CPUs count against them.
	expect(waits(host, leases, 2)?.ahead).toBe(1);
	expect(waits(host, [lease(2), lease(3, running({ priority: true }))], 2)).toEqual({
		reason: "queue",
		ahead: 0,
		running: 1,
	});
});

test("waiting priority callers keep their memory from each other, in order", () => {
	const host = testHost({ commands: 8, available: COMMAND_MEMORY });
	const leases = [lease(1), lease(2, { priority: true }), lease(3, { priority: true })];
	expect(starts(host, leases)).toEqual([2]);
	host.available = 2 * COMMAND_MEMORY;
	expect(starts(host, leases)).toEqual([2, 3]);
	expect(waits(testHost({ available: 0, idleFloor: false }), leases, 3)?.reason).toBe("memory");
	expect(starts(testHost({ available: 0, idleFloor: false }), leases)).toEqual([2]);
});

test("up to two light commands pass a heavier one, while it would not fit without them", () => {
	const host = testHost({ commands: 4, available: 30 * GiB });
	const build = lease(1, running({ cpus: 12, predictedBytes: 20 * GiB }));
	const head = lease(2, { cpus: 12, predictedBytes: 20 * GiB });
	const passed = (seq: number) => lease(seq, { ...light, ...running({ backfilled: true }) });
	const verdict = (leases: Lease[], seq: number) => schedule(host, leases, leases.find((each) => each.seq === seq)!, 0);
	expect(verdict([build, head, lease(3, light)], 3)).toEqual({ backfilled: true, inheritsParent: false });
	host.cpu = { avg10: 0, avg60: 20 };
	expect(schedule(host, [build, head, lease(3, light)], lease(3, light), SETTLE_MS * 2).wait).toBeDefined();
	host.cpu = null;
	// In order, two at once, whether they wait or run.
	expect(starts(host, [build, head, lease(3, light), lease(4, light), lease(5, light)])).toEqual([3, 4]);
	expect(starts(host, [build, head, passed(3), lease(4, light), lease(5, light)])).toEqual([4]);
	expect(starts(host, [build, head, passed(3), passed(4), lease(5, light)])).toEqual([]);
	// Not an ordinary command, nor one past a priority caller.
	expect(starts(host, [build, head, lease(3)])).toEqual([]);
	host.available = 20 * GiB + LIGHT_MEMORY;
	const first = lease(3, { priority: true, predictedBytes: 20 * GiB });
	expect(starts(host, [build, first, lease(4, light)])).toEqual([]);
	// Once the build ends the head fits but for those that passed it, so no more do.
	host.available = 21 * GiB;
	expect(starts(host, [head, passed(3), lease(4, light)])).toEqual([2]);
	host.available = 20 * GiB;
	expect(starts(host, [head, passed(3), lease(4, light)])).toEqual([]);
	// They too need room, and a host whose memory or CPUs are not saturated.
	expect(starts({ ...host, memoryPressure: () => STALLED }, [build, head, lease(3, light)])).toEqual([]);
	host.available = 20 * GiB + LIGHT_MEMORY;
	expect(starts(host, [build, head, lease(3, light)])).toEqual([3]);
	host.cpu = STALLED;
	expect(starts(host, [build, head, lease(3, light)])).toEqual([]);
	host.cpu = null;
	host.available -= 1;
	expect(starts(host, [build, head, lease(3, light)])).toEqual([]);
});

test("light backfill concurrency scales with host CPU budget on large hosts without starving the head", () => {
	expect(backfillLimit(4)).toBe(2);
	expect(backfillLimit(16)).toBe(2);
	expect(backfillLimit(32)).toBe(4);
	expect(backfillLimit(128)).toBe(16);
	const large = testHost({ commands: 32, available: 200 * GiB }); // 128 CPUs
	const runningHeavy = Array.from({ length: 10 }, (_, i) =>
		lease(i + 1, running({ cpus: 12, predictedBytes: 12 * GiB })),
	); // 120 CPUs, 120 GiB residual -> 8 free CPUs, 80 GiB free
	const head = lease(11, { cpus: 16, predictedBytes: 20 * GiB });
	const lights = Array.from({ length: 10 }, (_, i) => lease(12 + i, light));
	// Up to 8 light commands fit in the 8 free CPUs (below the 16-command limit on 128 CPUs), instead of capping at 2.
	expect(starts(large, [...runningHeavy, head, ...lights])).toEqual([12, 13, 14, 15, 16, 17, 18, 19]);
	// With 20 free CPUs and 32 GiB free (below head's 45 GiB), up to backfillLimit(128) = 16 light commands start.
	const memTight = testHost({ commands: 32, available: 140 * GiB });
	const headBigMem = lease(11, { cpus: 16, predictedBytes: 45 * GiB });
	const moreLights = Array.from({ length: 20 }, (_, i) => lease(12 + i, light));
	expect(starts(memTight, [...runningHeavy.slice(0, 9), headBigMem, ...moreLights])).toEqual(
		moreLights.slice(0, 16).map(({ seq }) => seq),
	);
	// Memory-tight backfill samples host.memory() once per schedule() call, not twice.
	let memoryCalls = 0;
	const countedHost: Host = {
		...memTight,
		memory() {
			memoryCalls++;
			return memTight.memory();
		},
	};
	expect(schedule(countedHost, [...runningHeavy.slice(0, 9), headBigMem, moreLights[0]!], moreLights[0]!, 0)).toEqual({
		backfilled: true,
		inheritsParent: false,
	});
	expect(memoryCalls).toBe(1);
});

test("stale host samples taken outside the write lock never over-admit memory, CPUs, or settling bursts", async () => {
	// 1. Concurrent admission while Caller 2 holds a stale available reading taken before Caller 1 admitted.
	{
		const ledger = testLedger();
		let raced = false;
		const host: Host = {
			cpuBudget: 16,
			idleFloor: true,
			memory() {
				if (!raced) {
					raced = true;
					// Caller 1 starts AFTER Caller 2 has started sampling, committing an 8 GiB reservation.
					ledger.enqueue(request({ cpus: 4, predictedBytes: 8 * GiB }), () => ({
						backfilled: false,
						inheritsParent: false,
					}));
				}
				return { total: 64 * GiB, available: 10 * GiB };
			},
			pressure: () => null,
		};
		const stop = new AbortController();
		const waited = new Promise<Wait>((resolve) => {
			void admit(ledger, host, stop.signal, {
				...request({ cpus: 4, predictedBytes: 8 * GiB }),
				waited: unwaited(),
				notice: (wait) => {
					resolve(wait);
					stop.abort();
				},
			}).catch(() => {});
		});
		expect(await waited).toEqual({ reason: "memory", ahead: 0, running: 1 });
	}

	// 2. Concurrent measure() increasing RSS between host.memory() and BEGIN IMMEDIATE cannot double-count headroom.
	{
		const ledger = testLedger();
		const runningId = ledger.enqueue(request({ cpus: 4, predictedBytes: 20 * GiB }), () => ({
			backfilled: false,
			inheritsParent: false,
		})).id;
		ledger.measure(runningId, 2 * GiB);
		let measured = false;
		const host: Host = {
			cpuBudget: 16,
			idleFloor: true,
			memory() {
				if (!measured) {
					measured = true;
					// Running command grows by 10 GiB (real available drops 30->20 GiB, headroom stays 12 GiB)
					// and commits measure(12 GiB) while Caller B still holds the pre-growth 30 GiB reading.
					ledger.measure(runningId, 12 * GiB);
				}
				return { total: 64 * GiB, available: 30 * GiB };
			},
			pressure: () => null,
		};
		const stop = new AbortController();
		const waited = new Promise<Wait>((resolve) => {
			void admit(ledger, host, stop.signal, {
				...request({ cpus: 4, predictedBytes: 16 * GiB }),
				waited: unwaited(),
				notice: (wait) => {
					resolve(wait);
					stop.abort();
				},
			}).catch(() => {});
		});
		// 16 GiB must NOT fit in 12 GiB real headroom even though stale available (30) - new residual (8) = 22 GiB.
		expect(await waited).toEqual({ reason: "memory", ahead: 0, running: 1 });
	}

	// 3. Stale alone check: another command starts between pre-lock warm and BEGIN IMMEDIATE, forcing pressure sampling
	// outside the lock on retry and honoring post-spike settling.
	{
		const now = 100_000;
		const ledger = testLedger(() => now);
		let pressureCalls = 0;
		let raced = false;
		const host: Host = {
			cpuBudget: 16,
			idleFloor: true,
			memory() {
				if (!raced) {
					raced = true;
					ledger.enqueue(request({ cpus: 4, predictedBytes: 4 * GiB }), () => ({
						backfilled: false,
						inheritsParent: false,
					}));
				}
				return { total: 64 * GiB, available: 64 * GiB };
			},
			pressure() {
				pressureCalls++;
				return { avg10: 5, avg60: 20 };
			},
		};
		let callsAtNotice = 0;
		const stop = new AbortController();
		const waited = new Promise<Wait>((resolve) => {
			void admit(ledger, host, stop.signal, {
				...request({ cpus: 4, predictedBytes: 4 * GiB }),
				waited: unwaited(),
				notice: (wait) => {
					callsAtNotice = pressureCalls;
					resolve(wait);
					stop.abort();
				},
			}).catch(() => {});
		});
		expect(await waited).toEqual({ reason: "load", ahead: 0, running: 1 });
		expect(callsAtNotice).toBe(1);
	}
});

test("Linux /proc and cgroup sampling runs outside the write lock with injected inputs", async () => {
	const root = tempDir();
	mkdirSync(join(root, "user/background.slice"), { recursive: true });
	const writeCgroup = (usedGiB: number, memPressureAvg10: number, cpuPressureAvg10: number) => {
		writeFileSync(join(root, "user/background.slice/memory.high"), `${32 * GiB}\n`);
		writeFileSync(join(root, "user/background.slice/memory.max"), "max\n");
		writeFileSync(join(root, "user/background.slice/memory.current"), `${usedGiB * GiB}\n`);
		writeFileSync(
			join(root, "user/background.slice/memory.stat"),
			`anon ${usedGiB * GiB}\nactive_file 0\ninactive_file 0\n`,
		);
		writeFileSync(
			join(root, "user/background.slice/memory.pressure"),
			`some avg10=${memPressureAvg10}.00 avg60=0.00 avg300=0.00 total=1\n`,
		);
		writeFileSync(join(root, "cpu.pressure"), `some avg10=${cpuPressureAvg10}.00 avg60=0.00 avg300=0.00 total=1\n`);
	};
	writeCgroup(8, 0, 0);
	const meminfo = [
		`MemTotal: ${64 * 2 ** 20} kB`,
		`MemAvailable: ${40 * 2 ** 20} kB`,
		`SwapTotal: ${4 * 2 ** 20} kB`,
		`SwapFree: ${4 * 2 ** 20} kB`,
	].join("\n");
	let cpuBudgetCalls = 0;
	let memCalls = 0;
	let memPressCalls = 0;
	let cpuPressCalls = 0;
	const linuxHost: Host = {
		get cpuBudget() {
			cpuBudgetCalls++;
			return 32;
		},
		idleFloor: true,
		memory() {
			memCalls++;
			const cap = cgroupMemory(root, "user", () => "/caller");
			const avail = linuxMemory(meminfo);
			return { total: Math.min(64 * GiB, cap.total), available: Math.min(avail, cap.available) };
		},
		memoryPressure() {
			memPressCalls++;
			return cgroupMemoryPressure(root, "user", () => "/caller", join(root, "host.mem.pressure"));
		},
		pressure() {
			cpuPressCalls++;
			return linuxPressure(join(root, "cpu.pressure"));
		},
	};
	const ledger = testLedger();
	// 1 running + 1 waiting heavy asking for 30 GiB (exceeds cgroup 24 GiB available) -> light backfills with 1 sample each.
	const runningId = ledger.enqueue(request({ cpus: 4, predictedBytes: 4 * GiB }), () => ({
		backfilled: false,
		inheritsParent: false,
	})).id;
	const headId = ledger.enqueue(request({ cpus: 4, predictedBytes: 30 * GiB }), () => ({ wait: true as const })).id;
	const lightId = await admit(ledger, linuxHost, new AbortController().signal, {
		...request(light),
		waited: unwaited(),
		notice() {},
	});
	expect(ledger.running(lightId)?.backfilled).toBe(true);
	expect(cpuBudgetCalls).toBe(1);
	expect(memCalls).toBe(1);
	expect(memPressCalls).toBe(1);
	expect(cpuPressCalls).toBe(1);
	ledger.release(lightId);

	// Elevated Linux cgroup memory.pressure blocks admission.
	writeCgroup(8, 30, 0);
	const stop = new AbortController();
	const waited = new Promise<Wait>((resolve) => {
		void admit(ledger, linuxHost, stop.signal, {
			...request(light),
			waited: unwaited(),
			notice: (wait) => {
				resolve(wait);
				stop.abort();
			},
		}).catch(() => {});
	});
	expect(await waited).toEqual({ reason: "memory", ahead: 1, running: 1 });
	ledger.release(headId);
	ledger.release(runningId);
});

test("light commands stop passing one that needs more than the host has as soon as it could run alone", () => {
	const passed = lease(3, { ...light, ...running({ backfilled: true }) });
	const memory = (total: number, available: number) => () => ({ total, available });
	for (const [host, head] of [
		[testHost(), { cpus: 12 }],
		[{ ...testHost({ commands: 8 }), memory: memory(16 * GiB, 11 * GiB) }, { predictedBytes: 20 * GiB }],
		[{ ...testHost({ commands: 8, idleFloor: false }), memory: memory(16 * GiB, 3 * GiB) }, {}],
	] as [Host, Partial<Lease>][]) {
		const leases = [lease(2, head), passed, lease(4, light)];
		expect(starts(host, leases)).toEqual([]);
		expect(starts(host, [leases[0]!, leases[2]!])).toContain(2);
	}
});

test("inside a gate, one command at a time runs on its reservation, however full the host", () => {
	const full = testHost({ commands: 1, available: 0, cpu: STALLED });
	const outer = lease(1, running());
	const child = (seq: number, fields: Partial<Lease> = {}) => lease(seq, { parentId: "1", ...fields });
	const inherits = running({ inheritsParent: true });
	const inherited = { backfilled: false, inheritsParent: true };
	expect(schedule(full, [outer, child(2)], child(2), 0)).toEqual(inherited);
	expect(waits(full, [outer, child(2, inherits), child(3)], 3)).toEqual({ reason: "queue", ahead: 0, running: 1 });
	// What a dead one left still runs there until it stops, and the next takes its turn then.
	expect(waits(full, [outer, child(2, { ...inherits, state: "reaping" }), child(3)], 3)?.reason).toBe("queue");
	expect(schedule(full, [outer, child(3)], child(3), 0)).toEqual(inherited);
	// Without the enclosing one, it stands alone in line.
	expect(waits(full, [lease(9, running()), child(3)], 3)?.reason).toBe("queue");
	// With room, one beside another holds its own.
	expect(schedule(testHost(), [outer, child(2, inherits), child(3)], child(3), 0)).toEqual({
		backfilled: false,
		inheritsParent: false,
	});
	// The larger of the two counts, once: 4 GiB, then 10.
	const host = testHost({ commands: 8 });
	needs(host, [outer, child(2, inherits), lease(3)], 3, 8 * GiB);
	needs(host, [outer, child(2, { ...inherits, predictedBytes: 10 * GiB }), lease(3)], 3, 14 * GiB);
	const wide = [outer, child(2, { ...inherits, cpus: 29 }), lease(3)];
	expect(waits(testHost({ commands: 8 }), wide, 3)?.reason).toBe("queue");
	// The outer scope's memory counts a nested one's with a reservation of its own, whose growth is not the outer's.
	const grown = child(2, running({ predictedBytes: 10 * GiB, currentRssBytes: 10 * GiB }));
	needs(host, [lease(1, running({ currentRssBytes: 11 * GiB })), grown, lease(3)], 3, 7 * GiB);
});

test("concurrent priority callers never start on the same free memory", async () => {
	const ledger = testLedger();
	const host = testHost({ commands: 1, available: COMMAND_MEMORY });
	const cancel = new AbortController();
	/** Queues a priority caller, returning its admission and what it first waits for. */
	const caller = () => {
		let admission!: Promise<string>;
		const waits = new Promise<Wait>((notice) => {
			admission = admit(ledger, host, cancel.signal, { ...request({ priority: true }), waited: unwaited(), notice });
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
	expect(ids(ledger)).toEqual([first]);
});

test("where the host has no idle floor, as on macOS, a command starts beside nothing whatever memory reads", () => {
	const host = testHost({ available: 0, idleFloor: false });
	expect(waits(host, [lease(1), lease(2)], 1)).toBeUndefined();
	expect(waits(host, [lease(1), lease(2)], 2)?.reason).toBe("memory");
	expect(waits(host, [lease(1, running()), lease(2)], 2)?.reason).toBe("memory");
	expect(thisHost.idleFloor).toBe(process.platform !== "darwin");
});

test("a state directory broken for another reason than a sandbox fails the gate", () => {
	const state = join(tempDir(), "file");
	writeFileSync(state, "");
	expect(() => testLedger(undefined, state)).toThrow();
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

test("stopping a scope kills it and those nested in it at any depth, but no other", async () => {
	const nested = ["quest-gate-a.scope", "quest-gate-a-1.scope", "quest-gate-a-1-2.scope"];
	const { directory, killed } = slice(
		Object.fromEntries([...nested, "quest-gate-ab.scope", "quest-gate-b.scope"].map((name) => [name, false])),
	);
	await stopScope(join(directory, nested[1]!));
	expect(killed()).toEqual(nested.slice(1));
	await stopScope(join(directory, nested[0]!));
	expect(killed()).toEqual(nested);
});

test("a scope's memory is what it and those nested in it hold, less file cache, plus swap", () => {
	const { directory } = slice({
		"quest-gate-a.scope": true,
		"quest-gate-a-1.scope": true,
		"quest-gate-ab.scope": true,
	});
	const holds = (name: string, current: number, cache: number, swap?: number) => {
		const files = {
			"memory.current": current,
			"memory.stat": `anon 1\nactive_file ${cache}\ninactive_file 1`,
			...(swap === undefined ? {} : { "memory.swap.current": swap }),
		};
		for (const [file, text] of Object.entries(files)) writeFileSync(join(directory, name, file), `${text}\n`);
	};
	const unit = join(directory, "quest-gate-a.scope");
	expect(scopeMemory(unit)).toBeUndefined();
	holds("quest-gate-a.scope", 100, 9, 5);
	holds("quest-gate-ab.scope", 1000, 0);
	expect(scopeMemory(unit)).toBe(95);
	holds("quest-gate-a-1.scope", 50, 60, 7);
	expect(scopeMemory(unit)).toBe(102);
});

test("a scope systemd already removed is stopped, and those nested in it are still killed", async () => {
	const { directory, killed } = slice({ "quest-gate-a-1.scope": false });
	await stopScope(join(directory, "quest-gate-a.scope"));
	expect(killed()).toEqual(["quest-gate-a-1.scope"]);
	await expect(stopScope(join(directory, "missing", "quest-gate-a.scope"))).rejects.toThrow(/cannot confirm .* ENOENT/);
});

test("a scope that keeps its processes, or one nested in it, fails the stop", async () => {
	const { directory } = slice({ "quest-gate-a.scope": false, "quest-gate-a-1.scope": true });
	await expect(stopScope(join(directory, "quest-gate-a-1.scope"), 0)).rejects.toThrow("cannot confirm that");
	await expect(stopScope(join(directory, "quest-gate-a.scope"), 0)).rejects.toThrow(
		"quest-gate-a-1.scope still holds processes",
	);
});

test.if(REFUSES)("a ledger in a state directory that cannot be written is shared under TMPDIR, saying so once", () => {
	const scratch = tempDir();
	const state = unwritable();
	// The fallback warning is once per process, including unrelated uses of the gate directory.
	const module = fileURLToPath(new URL("../src/ci/lease-ledger.ts", import.meta.url));
	const script = `import { LeaseLedger } from ${quote(module)};
		console.log(JSON.stringify([new LeaseLedger().path, new LeaseLedger().path]));`;
	const child = spawnSync(process.execPath, [config, "-e", script], {
		env: { ...process.env, TMPDIR: scratch, XDG_STATE_HOME: state },
		encoding: "utf8",
	});
	expect(child.status, child.stderr).toBe(0);
	const [path, again] = JSON.parse(child.stdout);
	expect(path.startsWith(`${scratch}/quest-gate-`)).toBe(true);
	expect(again).toBe(path);
	expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
	expect(child.stderr.trim().split("\n")).toEqual([expect.stringContaining("do not count the host's")]);
});

test("concurrent processes never exceed the CPUs, and every one runs", async () => {
	const dir = tempDir();
	const log = join(dir, "log");
	const script = join(dir, "caller.ts");
	writeFileSync(log, "");
	writeFileSync(
		script,
		`import { appendFileSync } from "node:fs";
		import { admit } from ${quote(fileURLToPath(new URL("../src/ci/gate.ts", import.meta.url)))};
		import { LeaseLedger } from ${quote(fileURLToPath(new URL("../src/ci/lease-ledger.ts", import.meta.url)))};
		const ledger = new LeaseLedger();
		const host = { cpuBudget: 8, idleFloor: true, memory: () => ({ total: 1, available: 64 }), pressure: () => null };
		const options = { ...${JSON.stringify(request({ predictedBytes: 0 }))}, waited: { load: 0, memory: 0, queue: 0 }, notice() {} };
		const id = await admit(ledger, host, new AbortController().signal, options);
		appendFileSync(${quote(log)}, "+");
		await new Promise((resolve) => setTimeout(resolve, 20));
		appendFileSync(${quote(log)}, "-");
		ledger.release(id);
		ledger.close();`,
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

test("a queued caller learns why it waits, starts once CPUs free, and leaves the ledger when cancelled", async () => {
	const ledger = testLedger();
	const host = testHost({ commands: 1 });
	const stop = new AbortController();
	const waited = unwaited();
	const caller = (notice: (wait: Wait) => void) => admit(ledger, host, stop.signal, { ...request(), waited, notice });
	const held = await caller(() => {});
	expect(ledger.leases()).toMatchObject([{ id: held, state: "running", admittedAt: expect.any(Number) }]);
	const noted: Wait[] = [];
	const own = await caller((wait) => {
		noted.push(wait);
		ledger.release(held);
	});
	expect(noted).toEqual([{ reason: "queue", ahead: 0, running: 1 }]);
	expect(waited.queue).toBeGreaterThan(0);
	expect(waited.memory).toBe(0);
	const cancelled = caller(() => stop.abort("SIGTERM"));
	expect(await cancelled.catch((error) => error)).toBeInstanceOf(Error);
	expect(ids(ledger)).toEqual([own]);
});

test("a saturated host holds a command with free CPUs, but never the only one", () => {
	const beside = [lease(1, running()), lease(2)];
	const first = [lease(1), lease(2)];
	const urgent = [lease(1, running()), lease(2, { priority: true })];
	for (const idleFloor of [true, false]) {
		const host = testHost({ commands: 8, idleFloor, cpu: STALLED });
		expect(waits(host, beside, 2)).toEqual({ reason: "load", ahead: 0, running: 1 });
		// Work outside the gate may saturate the host for good, so one starts at a time, the first in line.
		expect(waits(host, first, 1)).toBeUndefined();
		expect(waits(host, first, 2)).toEqual({ reason: "load", ahead: 1, running: 0 });
		expect(waits(host, urgent, 2)).toBeUndefined();
		host.cpu = null;
		expect(waits(host, beside, 2)).toBeUndefined();
	}
	// A priority caller still waits for memory.
	expect(waits(testHost({ available: 0, cpu: STALLED }), urgent, 2)?.reason).toBe("memory");
});

test("a waiting gate measures each poll independently until idle CPUs return", async () => {
	const ledger = testLedger();
	hold(ledger);
	const host = testHost({ cpu: STALLED });
	const samples = [0, 3, 3, 77];
	let polls = 0;
	const cpuTicks = () => {
		const idle = samples.shift()!;
		return { busy: 100 * (4 - samples.length) - idle, idle };
	};
	await admit(ledger, { ...host, cpuTicks }, new AbortController().signal, {
		...request(),
		waited: unwaited(),
		notice: ({ reason }) => {
			expect(reason).toBe("load");
			expect(++polls).toBeLessThanOrEqual(2);
		},
	});
	expect(polls).toBe(2);
});

test("pinned stalls leave room, while a busy host holds through a short dip and spaces the recovery", () => {
	const host = testHost({ commands: 8 });
	const leases = [lease(1, running()), lease(2), lease(3)];
	const before = linuxCpuTicks("cpu  100 0 0 1000 50 0 0 0 0 0");
	const pinned = linuxCpuTicks("cpu  163 0 0 1177 50 0 0 0 0 0");
	const busy = linuxCpuTicks("cpu  1337 0 0 1043 49 0 0 0 0 0");
	host.cpu = measuredPressure({ avg10: 86, avg60: 69 }, before, pinned);
	expect(starts(host, leases)).toEqual([2, 3]);
	for (const avg10 of [25, 20, 14, 16, 12]) {
		host.cpu = measuredPressure({ avg10, avg60: 20 }, before, busy);
		expect(starts(host, leases, SETTLE_MS - 1)).toEqual([]);
	}
	expect(starts(host, leases, SETTLE_MS)).toEqual([2]);
	host.cpu = measuredPressure({ avg10: 12, avg60: 20 }, before, pinned);
	expect(starts(host, leases)).toEqual([2, 3]);
});

test("idle includes I/O wait, excludes stolen time and counts guest time only once", () => {
	const before = linuxCpuTicks("cpu  0 0 0 0 0 0 0 0 0 0");
	const after = linuxCpuTicks("cpu  50 5 10 2 8 5 5 15 25 5\ncpu0 1 2 3 4");
	const pressure = measuredPressure({ avg10: 40, avg60: 15 }, before, after);
	expect(pressure.idlePercent).toBe(10);
	expect(saturated(pressure, 40)).toBe(false);
	expect(saturated({ ...pressure, idlePercent: 9.99 }, 128)).toBe(true);
	// The kernel reclassifies 50 ticks of an existing I/O wait. Only 25 new ticks were idle.
	const waiting = linuxCpuTicks("cpu  0 0 0 0 50 0 0 0 0 0");
	const released = linuxCpuTicks("cpu  575 0 0 75 0 0 0 0 0 0");
	expect(measuredPressure(pressure, waiting, released).idlePercent).toBeCloseTo(100 / 24);
	expect(measuredPressure(pressure, waiting, after).idlePercent).toBe(0);
	expect(() => linuxCpuTicks("cpu  1 2")).toThrow("CPU ticks");
	expect(() => measuredPressure(pressure, before, before)).toThrow("CPU usage");
});

test("spare CPUs must fit a default command beside work outside the gate", () => {
	const host = testHost({ commands: 4 });
	const leases = [lease(1, running()), lease(2)];
	for (const idlePercent of [12, 24.99, 25]) {
		host.cpu = { avg10: 60, avg60: 60, idlePercent };
		expect(starts(host, leases)).toEqual(idlePercent < 25 ? [] : [2]);
	}
});

test("what a saturated host held starts one at a time until its long average eases", () => {
	const host = testHost({ commands: 8, cpu: { avg10: 5, avg60: 30 } });
	const old = lease(1, running({ admittedAt: -60_000 }));
	expect(starts(host, [old, lease(2), lease(3)])).toEqual([2]);
	const leases = [old, lease(2, running()), lease(3)];
	expect(starts(host, leases, SETTLE_MS - 1)).toEqual([]);
	expect(starts(host, leases, SETTLE_MS)).toEqual([3]);
	host.cpu = { avg10: 5, avg60: 14.99 };
	expect(starts(host, leases)).toEqual([3]);
	expect(starts(host, [old, lease(2), lease(3)])).toEqual([2, 3]);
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
	for (const [pressure, expected] of cases) expect([pressure, saturated(pressure, 40)]).toEqual([pressure, expected]);
});

test("a burst of stalls holds the gate within seconds, and releases it once, soon after it ends", () => {
	/** When `saturated` changes, in seconds, for a host fully stalled for its first `burst` of 120, as Linux averages it. */
	const changes = (burst: number) => {
		const pressure = { avg10: 0, avg60: 0 };
		const found: number[] = [];
		for (let at = 2; at <= 120; at += 2) {
			const before = saturated(pressure, 40);
			const stalled = at <= burst ? 100 : 0;
			pressure.avg10 += (stalled - pressure.avg10) * (1 - Math.exp(-2 / 10));
			pressure.avg60 += (stalled - pressure.avg60) * (1 - Math.exp(-2 / 60));
			if (saturated(pressure, 40) !== before) found.push(at);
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
			expect(waits(host, [lease(1, { priority })], 1)?.reason).toBe(holds ? "memory" : undefined);
	}
	expect(waits({ ...testHost(), memoryPressure: () => null }, [lease(1)], 1)).toBeUndefined();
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
	expect(waits(testHost({ available: 0 }), [lease(1, light)], 1)?.reason).toBe("memory");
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
	const admit = vi.spyOn(admission, "admit").mockResolvedValue("agent-1");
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
		admit.mockResolvedValueOnce(false);
		expect(await main(["admit", "--try", "--print-lease"], { stdout: write, stderr: write })).toBe(3);
		expect(output).toEqual([]);
		for (const args of [["--try"], []]) {
			output.length = 0;
			expect(await main(["admit", ...args, "--print-lease"], { stdout: write, stderr: write })).toBe(0);
			expect(output.join("").trim()).toBe("agent-1");
		}
		admit.mockClear();
		for (const args of [["--probe"], ["--rank", "-"]])
			expect(await main(["admit", ...args, "--print-lease"], { stdout: write, stderr: write })).toBe(2);
		expect(admit).not.toHaveBeenCalled();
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
		printLease: true,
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
					headroomPerDay: 24.5,
					resetsAt: future,
					account: "acct-a",
					models: { "gemini-4-neon": { remainingPercent: 82, headroomPerDay: 24.5, resetsAt: future } },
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
			headroomPerDay: 24.5,
			resetsAt: future,
			account: "acct-a",
			models: { "gemini-4-neon": { remainingPercent: 82, headroomPerDay: 24.5, resetsAt: future } },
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
