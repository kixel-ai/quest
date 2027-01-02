// Host-wide command admission: each waiting or running gate holds a lease (see lease-ledger.ts) on the CPUs and memory
// its command may use, and starts once those of the commands running and waiting ahead of it leave room, and the host's
// CPUs are not saturated. The gate then owns the command's descendants until they stop (see sys/supervise.ts).
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { availableParallelism, cpus, freemem, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isCommandName } from "@kixel-ai/quest-core/command";
import { Refusal } from "@kixel-ai/quest-core/errors";
import { type GateWaited, UNMEASURED, type WaitReason } from "@kixel-ai/quest-core/host-metrics";
import { programName, questCommand, unwrap } from "@kixel-ai/quest-core/wrappers";
import { logWait } from "../pr/waits";
import { type Canceller, cancelled, interrupts } from "../sys/interrupt";
import { envSessions } from "../sys/session";
import {
	CANCEL_GRACE,
	type Placement,
	type SuperviseMetrics,
	type SuperviseOptions,
	scopeUnit,
	supervise,
} from "../sys/supervise";
import { gateContext, gateSource, isoTime, logHostRun } from "../telemetry/host-runs";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import { repeated, worktree } from "./failures";
import {
	commands,
	type Decide,
	type Lease,
	LeaseLedger,
	type LeaseRequest,
	type LedgerSample,
	occupies,
	reservations,
} from "./lease-ledger";
import { MemoryProfile } from "./memory-profile";

/** How often a gate checks whether its parent still runs. */
const POLL_MS = 250;

/** How long an admitted command takes to show in Linux's shortest CPU stall average, which spans 10 seconds. */
export const SETTLE_MS = 10_000;

/** The memory a command reserves unless it declares its own: one parallel build's typical working set, less on a small host. */
export const COMMAND_MEMORY = 4 * 2 ** 30;

/**
 * What a check declared light, such as a formatter or linter, reserves instead, and the most a command may declare and
 * still pass heavier ones that wait: over twice the most any of this
 * repository's `phase = "fast"` tests used at its peak (326 MiB).
 */
export const LIGHT_MEMORY = 2 ** 30;

/** The CPUs a command reserves unless it declares its own. */
export const COMMAND_CPUS = 4;

/** The CPUs a light one does. */
export const LIGHT_CPUS = 1;

/** The minimum light commands that may run at once ahead of a waiting heavy command. */
const BACKFILL = 2;

/**
 * The most light commands that may backfill ahead of a waiting heavy command on a host with `cpuBudget` CPUs:
 * two on small hosts (<= 23 CPUs), scaling to an eighth of the CPU budget on large build hosts (16 light 1-CPU /
 * <= 1 GiB commands, <= 16 GiB combined, on a 128-core / 256 GiB host where #3131 observed 76-83 queued commands,
 * keeping >= 87.5% of CPUs and RAM for steady builds) while `backfills()` still stops new backfills as soon as
 * `head` would fit without them.
 */
export const backfillLimit = (cpuBudget: number): number => Math.max(BACKFILL, Math.floor(cpuBudget / 8));

/** The outermost gate's execution budget, excluding its wait for admission. */
const DEFAULT_TIMEOUT = 55 * 60_000;

/** The enclosing gate's lease, which it sets for its command. */
const LEASE = "QUEST_GATE_LEASE";
/** The effective CPU reservation the admitted command runs on. */
const CPUS = "QUEST_GATE_CPUS";
/** The lease `quest admit --print-lease` printed, which the first gate of the agent it admitted takes over. */
const ADMIT_LEASE = "QUEST_GATE_ADMIT_LEASE";
/** Set to 1 where a check that lands PRs starts, which goes ahead of other work. */
const PRIORITY = "QUEST_GATE_PRIORITY";
/** Set for a `quest test` run under an explicit deadline, which then bounds its tasks in place of the default one. */
const BOUNDED = "QUEST_GATE_BOUNDED";
const EXPIRED = Symbol("gate deadline");
const PARENT_EXITED = Symbol("gate parent exited");

/** What the gate reads of the host, replaceable in tests. */
export interface Host {
	/** The CPUs commands may reserve at once, never fewer than one takes by default. */
	cpuBudget: number;
	/** Whether a command waits for free memory even with nothing else running. */
	idleFloor: boolean;
	/** The memory gated commands may use, and how much of it is free now, in bytes. */
	memory(): { total: number; available: number; capped?: boolean };
	/** How long tasks stall for memory, or null or absent where nothing measures it, as off Linux. */
	memoryPressure?(): Pressure | null;
	/** How contended its CPUs are, whatever uses them, or null where nothing measures it, as on Windows. */
	pressure(): Pressure | null;
	/** Linux aggregate CPU counters, for measuring spare capacity over a poll. */
	cpuTicks?(): CpuTicks;
}

type Stalls = { avg10: number; avg60: number; idlePercent?: number };

/**
 * A short and a long average of CPU contention: on Linux, the percent of the last 10 and 60 seconds some task waited
 * for a CPU (PSI `some`); on macOS, the load average per CPU over 1 and 5 minutes.
 */
export type Pressure = Stalls | { load1: number; load5: number };

// The saturated builder had 4.3 of 128 CPUs idle (3.4%). Require at least twice that margin, rounded
// up to a tenth of the host, before ignoring stalls. Pinned simulators left 17.7 of 24 idle (74%).
// Smaller hosts must also have room for a default command beside work outside the gate.
const spare = (pressure: Pressure, budget: number) =>
	"avg10" in pressure && (pressure.idlePercent ?? 0) >= Math.max(10, (100 * COMMAND_CPUS) / budget);

/**
 * Whether the host's CPUs have more work than they can run: a spike in the short average alone, or a lower level both
 * averages hold. After a spike the long average keeps the lower level in force, so admission does not flap around the
 * higher one, and either average falling below the lower level ends it.
 *
 * The maintainer chose 15% in https://github.com/kixel-ai/quest/pull/2152, and 1.5 to 2 load per CPU in planning
 * https://github.com/kixel-ai/quest/issues/2493. 40% catches the burst reported there, which stalled Linux 41% before
 * its 60-second average showed it.
 */
export function saturated(pressure: Pressure | null, budget: number): boolean {
	if (pressure === null || spare(pressure, budget)) return false;
	const { short, long, sustained, spike } = levels(pressure);
	return short >= spike || (short >= sustained && long >= sustained);
}

/**
 * Whether the host's CPUs are saturated over a minute, for admitting a new agent that will not run its first build
 * immediately. On Linux, ignores a brief 10-second PSI spike (`avg10 >= 40%`) while `avg60` stays below 15%, avoiding
 * false busy readings on high-core hosts during short parallel test bursts. On macOS, `load1` already spans a minute.
 * While the gate spaces out queued commands, the long average alone keeps the throttle in force.
 */
export function sustainedSaturated(pressure: Pressure | null, budget: number, settlingActive = false): boolean {
	if (pressure === null || spare(pressure, budget)) return false;
	const { short, long, sustained, spike } = levels(pressure);
	return "avg10" in pressure
		? long >= sustained && (settlingActive || short >= sustained)
		: short >= spike || (long >= sustained && (settlingActive || short >= sustained));
}

function elevated(pressure: Pressure): boolean {
	const { short, long, sustained } = levels(pressure);
	return Math.max(short, long) >= sustained;
}
const levels = (pressure: Pressure) =>
	"avg10" in pressure
		? { short: pressure.avg10, long: pressure.avg60, sustained: 15, spike: 40 }
		: { short: pressure.load1, long: pressure.load5, sustained: 1.5, spike: 2 };

/** Every CPU, not only those the caller may run on, so callers with different affinities agree. */
const hostCpus = () => Math.max(availableParallelism(), cpus().length);

/**
 * This host. macOS keeps little memory free and compresses or swaps instead, so with nothing running there a command starts at
 * once.
 */
export const thisHost: Host = {
	get cpuBudget() {
		return Math.max(COMMAND_CPUS, hostCpus());
	},
	idleFloor: process.platform !== "darwin",
	cpuTicks: process.platform === "linux" ? linuxCpuTicks : undefined,
	memory() {
		const total = totalmem();
		if (process.platform === "darwin") return { total, available: readDarwinMemory() };
		if (process.platform !== "linux") return { total, available: freemem() };
		return linuxHostMemory(total, linuxMemory(readFileSync("/proc/meminfo", "utf8")), cgroupMemory());
	},
	pressure() {
		if (process.platform === "linux") return linuxPressure();
		return process.platform === "darwin" ? darwinPressure(loadavg(), hostCpus()) : null;
	},
	memoryPressure() {
		return process.platform === "linux" ? cgroupMemoryPressure() : null;
	},
};

/** Combine Linux physical memory with any cgroup v2 cap on the slice gated commands run in. */
export function linuxHostMemory(
	physical: number,
	available: number,
	cap: { total: number; available: number },
): { total: number; available: number; capped?: boolean } {
	return {
		total: Math.min(physical, cap.total),
		available: Math.min(available, cap.available),
		...(cap.total < physical ? { capped: true } : {}),
	};
}

/**
 * Linux's available memory from `/proc/meminfo`, or none once the host nears systemd-oomd's swap kill, which takes both
 * memory and swap over 90% used by default: a 10-point margin on each. Swap alone may stay full long after a burst, as
 * idle pages are not read back, so it counts only while memory is short too.
 */
export function linuxMemory(meminfo: string): number {
	const read = (name: string) => {
		const kibibytes = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo)?.[1];
		if (kibibytes === undefined) throw new Error(`gate cannot read Linux's ${name}`);
		return Number(kibibytes) * 1024;
	};
	const [total, available, swap, swapFree] = [
		read("MemTotal"),
		read("MemAvailable"),
		read("SwapTotal"),
		read("SwapFree"),
	];
	const oomdFloor = 0.1 * total + 8 * 2 ** 30;
	return swap > 0 && swapFree <= 0.2 * swap && available <= Math.min(0.2 * total, oomdFloor) ? 0 : available;
}

/** Linux's stalls for the resource `file` names, its CPUs' by default, or null where the kernel keeps none. */
export function linuxPressure(file = "/proc/pressure/cpu"): Pressure | null {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		// Built without PSI, or with it off at boot (`psi=0`), or a cgroup that does not exist or was just removed.
		if (["ENOENT", "ENODEV", "EOPNOTSUPP", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? ""))
			return null;
		throw error;
	}
	const some = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?) /m.exec(text);
	if (some === null) throw new Error(`gate cannot read pressure from ${file}`);
	return { avg10: Number(some[1]), avg60: Number(some[2]) };
}

interface CpuTicks {
	busy: number;
	idle: number;
}

/** /proc/stat counts guest time in user/nice already. Stolen time is unavailable to this host. */
export function linuxCpuTicks(stat = readFileSync("/proc/stat", "utf8")): CpuTicks {
	const ticks = /^cpu +((?:\d+ +){7}\d+)\b/.exec(stat);
	if (!ticks) throw new Error("gate cannot read CPU ticks from /proc/stat");
	const [user, nice, system, idle, iowait, irq, softirq, steal] = ticks[1]!.split(/ +/).map(Number);
	const busy = user! + nice! + system! + irq! + softirq! + steal!;
	// A CPU waiting for I/O is free. Linux can reclassify a whole sleep between these counters,
	// so sum them before differencing (proc_stat(5)).
	return { busy, idle: idle! + iowait! };
}

/** A reclassification between the kernel's two reads can still make combined idle fall. */
export function measuredPressure(pressure: Stalls, before: CpuTicks, after: CpuTicks): Stalls {
	const idle = Math.max(0, after.idle - before.idle);
	const busy = after.busy - before.busy;
	if (busy < 0 || idle + busy === 0) throw new Error("gate cannot measure CPU usage from /proc/stat");
	return { ...pressure, idlePercent: (100 * idle) / (idle + busy) };
}

/**
 * Measure across a waiting command's normal backoff. One-shot agent probes and claims have no earlier
 * poll, so take one head-of-queue interval only when PSI could hold work. Always outside the ledger.
 */
export async function samplePressure(host: Host, signal?: AbortSignal, backoff?: number): Promise<Pressure | null> {
	const pressure = host.pressure();
	const before = pressure && "avg10" in pressure && elevated(pressure) ? host.cpuTicks?.() : undefined;
	if (!before && backoff === undefined) return pressure;
	await sleep(backoff ?? admissionBackoff(0), undefined, { signal });
	const current = host.pressure();
	return before && host.cpuTicks && current && "avg10" in current
		? measuredPressure(current, before, host.cpuTicks())
		: current;
}

/** macOS's load averages per CPU, rounded to hundredths as the kernel reports Linux's stalls. */
export function darwinPressure([one, five]: number[], count: number): Pressure {
	const each = (load: number) => Math.round((load / count) * 100) / 100;
	return { load1: each(one!), load5: each(five!) };
}

const CGROUPS = "/sys/fs/cgroup";
const userManager = () => `user.slice/user-${process.getuid?.()}.slice/user@${process.getuid?.()}.service`;
const ownCgroup = () => /^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? "";

/**
 * The path below `root` of the cgroup gated commands run in: the user manager's `background.slice`, or without a
 * manager, as in a container, the caller's own.
 */
const gatedCgroup = (root: string, manager: string, own: () => string) =>
	(existsSync(join(root, manager)) ? `${manager}/background.slice` : own()).split("/").filter(Boolean);

/** The memory stalls of the cgroup gated commands run in, which systemd-oomd judges, or without it the host's. */
export function cgroupMemoryPressure(
	root = CGROUPS,
	manager = userManager(),
	own = ownCgroup,
	host = "/proc/pressure/memory",
): Pressure | null {
	return linuxPressure(join(root, ...gatedCgroup(root, manager, own), "memory.pressure")) ?? linuxPressure(host);
}

/**
 * What the caps on the cgroup gated commands run in, and on those above it, leave them. Past `memory.high` the kernel
 * throttles them however much the host has free. File cache counts as free, since the kernel reclaims it first, and
 * swapped pages as used, since they return to memory once touched.
 */
export function cgroupMemory(
	root = CGROUPS,
	manager = userManager(),
	own = ownCgroup,
): { total: number; available: number } {
	const names = gatedCgroup(root, manager, own);
	let [total, available] = [Infinity, Infinity];
	for (let depth = names.length; depth >= 0; depth--) {
		const read = (name: string) => readFileSync(join(root, ...names.slice(0, depth), name), "utf8");
		try {
			const caps = ["memory.high", "memory.max"].map((name) => read(name).trim());
			const cap = Math.min(...caps.map((bytes) => (bytes === "max" ? Infinity : Number(bytes))));
			if (cap === Infinity) continue;
			const cache = [...read("memory.stat").matchAll(/^(?:in)?active_file (\d+)$/gm)];
			const held = Number(read("memory.current")) - cache.reduce((sum, [, bytes]) => sum + Number(bytes), 0);
			const used = Math.max(0, held) + swapped(join(root, ...names.slice(0, depth)));
			total = Math.min(total, cap);
			available = Math.min(available, Math.max(0, cap - used));
		} catch (error) {
			// The root, a slice that holds nothing yet, or a cgroup without a memory controller caps nothing itself.
			if (!["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
	}
	return { total, available };
}

/** The bytes the cgroup at `directory` has in swap: none where the kernel does not count them. */
function swapped(directory: string): number {
	try {
		return Number(readFileSync(join(directory, "memory.swap.current"), "utf8"));
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return 0;
		throw error;
	}
}

/**
 * macOS available memory from `vm_stat`'s output: `total` less wired, compressed, and anonymous memory that is not
 * purgeable, as Activity Monitor counts memory used, so file cache, which macOS reclaims at once, counts as available.
 */
export function darwinMemory(vmStat: string, total: number): number {
	const size = /page size of (\d+) bytes/.exec(vmStat)?.[1];
	if (size === undefined) throw new Error("gate cannot read macOS vm_stat's page size");
	const pages = (key: string) => {
		const value = new RegExp(`^${key}:\\s+(\\d+)\\.$`, "m").exec(vmStat)?.[1];
		if (value === undefined) throw new Error(`gate cannot read macOS vm_stat's ${key}`);
		return Number(value) * Number(size);
	};
	const used =
		pages("Pages wired down") +
		pages("Pages occupied by compressor") +
		Math.max(0, pages("Anonymous pages") - pages("Pages purgeable"));
	return Math.max(0, total - used);
}

/** macOS available memory now (see `darwinMemory`). */
function readDarwinMemory(): number {
	const vmStat = spawnSync("/usr/bin/vm_stat", { encoding: "utf8", env: { LC_ALL: "C" } });
	if (vmStat.error || vmStat.status !== 0)
		throw new Error(`gate cannot run vm_stat: ${vmStat.error?.message ?? vmStat.stderr.trim()}`);
	return darwinMemory(vmStat.stdout, totalmem());
}

/** The memory one command, or one agent's work, reserves on a host with `total`. */
export const commandMemory = (total: number) => Math.min(COMMAND_MEMORY, Math.floor(total / 4));

/** The share of its memory still kept for work admitted at `since`: all of it then, shrinking linearly to none `span` ms later. */
export const reserved = (since: number, now: number, span: number) => Math.max(0, 1 - Math.abs(now - since) / span);

/** Why a gate still waits, and its place. */
export interface Wait {
	reason: WaitReason;
	/** Commands waiting ahead of it, and running. */
	ahead: number;
	running: number;
}

/** The next admission wait, with exact short waits for a nearly empty queue and bounded jitter beyond it. */
export function admissionBackoff(ahead: number, random = Math.random): number {
	const base = ahead <= 1 ? 250 : Math.min(2000, 250 * 2 ** Math.ceil(Math.log2(ahead)));
	return base === 250 ? base : Math.min(2000, Math.round(base * (0.75 + random() * 0.5)));
}

/** A verdict on one queued command: why it waits, or how it starts. */
type Verdict = ReturnType<Decide<Wait>>;

const STARTS: Verdict = { backfilled: false, inheritsParent: false };

const sum = (leases: Lease[], of: (lease: Lease) => number) => leases.reduce((total, lease) => total + of(lease), 0);

/** The memory a running command may yet take beyond what the host's available memory already shows. */
const residual = ({ predictedBytes, currentRssBytes }: Lease) => Math.max(0, predictedBytes - currentRssBytes);

/** Memory already promised beyond what the host's available reading reflects. */
export function committedMemory(total: number, running: Lease[], waiting: Lease[]): number {
	return sum(running, residual) + sum(waiting, ({ predictedBytes }) => Math.min(predictedBytes, total));
}

/**
 * Whether the queued command `own` may start now, beside the rest of `leases`.
 *
 * A command starts first come, first served, once its CPUs and memory fit beside those running and those waiting ahead.
 * With `priority`, it passes the others and the CPU checks, waiting only for memory behind the priority ones before it.
 * With nothing running or ahead, any command starts once the memory one takes by default is free, so one that reserves
 * more than the host ever has, or CPUs saturated by work outside the gate that never ends, cannot hold it for good.
 *
 * Inside another gate, one command at a time runs on that gate's reservation whatever the host has left, since the gate
 * around it waits for it, and those beside it wait for room of their own or for their turn on it.
 */
export function schedule(host: Host, leases: Lease[], own: Lease, now: number): Verdict {
	if (leases.some(({ id, state }) => id === own.parentId && state === "running")) {
		const taken = leases.some((each) => each.parentId === own.parentId && each.inheritsParent && occupies(each));
		if (!taken) return { backfilled: false, inheritsParent: true };
	}
	const others = commands(leases).filter(({ id }) => id !== own.id);
	const running = others.filter(occupies);
	const { priority } = own;
	const ahead = others.filter(
		(each) => !occupies(each) && (each.priority === priority ? each.seq < own.seq : each.priority),
	);
	const wait = (reason: WaitReason): Verdict => ({ wait: { reason, ahead: ahead.length, running: running.length } });

	const { cpuBudget } = host;
	const cpusOf = ({ cpus }: Lease) => Math.min(cpus, cpuBudget);
	const freeCpus = cpuBudget - sum(running, cpusOf);
	const alone = running.length + ahead.length === 0;
	const stalled = memorySaturated(host.memoryPressure?.() ?? null);
	const head = priority ? undefined : [...ahead].sort((a, b) => Number(b.priority) - Number(a.priority))[0];
	let sampledMemory: ReturnType<Host["memory"]> | undefined;
	const readMemory = () => (sampledMemory ??= host.memory());
	/** Whether it may start ahead of those waiting, given why it would otherwise wait. */
	const orBackfill = (reason: WaitReason): Verdict =>
		head !== undefined && !stalled && backfills(host, readMemory, own, head, ahead, running, now)
			? { backfilled: true, inheritsParent: false }
			: wait(reason);

	if (!priority && !alone && freeCpus < cpusOf(own) + sum(ahead, cpusOf)) return orBackfill("queue");
	if (stalled) return wait("memory");
	if (!host.idleFloor && alone) return STARTS;
	const { total, available } = readMemory();
	const memoryOf = ({ predictedBytes }: Lease) => Math.min(predictedBytes, total);
	const needed = alone
		? Math.min(memoryOf(own), commandMemory(total))
		: memoryOf(own) + committedMemory(total, running, ahead);
	if (available < needed) return orBackfill("memory");
	if (priority || alone) return STARTS;
	const pressure = host.pressure();
	if (pressure === null) return STARTS;
	// Right after saturation, start one at a time, or all it held would start at once. Linux's average shows each before
	// the next; macOS's 1-minute load shows it only in part, so there this just spaces them.
	return held(pressure, cpuBudget, running, now, ahead.length > 0) ? wait("load") : STARTS;
}

/** After saturation, space starts until either the long average cools or spare capacity returns. */
function held(pressure: Pressure, budget: number, running: Lease[], now: number, waiting: boolean): boolean {
	if (saturated(pressure, budget)) return true;
	const { long, sustained } = levels(pressure);
	return (
		!spare(pressure, budget) &&
		long >= sustained &&
		(waiting || running.some(({ admittedAt }) => Math.abs(now - admittedAt!) < SETTLE_MS))
	);
}

/**
 * Whether `head` would fit in CPUs and memory once the already-backfilled commands in `running` exit.
 * Shared by `backfills()` and `admission.ts` so both stop admitting new light backfills at the exact same boundary.
 */
export function headFitsWithoutBackfills(
	{ cpuBudget, idleFloor }: Pick<Host, "cpuBudget" | "idleFloor">,
	head: Lease,
	running: Lease[],
	total: number,
	available: number,
): boolean {
	const passed = running.filter(({ backfilled }) => backfilled);
	const steady = running.filter(({ backfilled }) => !backfilled);
	const headMemory =
		steady.length > 0
			? Math.min(head.predictedBytes, total)
			: idleFloor
				? Math.min(head.predictedBytes, commandMemory(total))
				: 0;
	const cpusOf = ({ cpus }: Lease) => Math.min(cpus, cpuBudget);
	// What it holds may be unmeasured. Counting all it reserved can only stop the light ones early.
	const frees = ({ predictedBytes, currentRssBytes }: Lease) => Math.max(predictedBytes, currentRssBytes);
	return (
		available + sum(passed, frees) - sum(steady, residual) >= headMemory &&
		cpuBudget - sum(steady, cpusOf) >= cpusOf(head)
	);
}

/**
 * Whether the light command `own` may start ahead of `head`, the first of those waiting. It may only while `head` would
 * not fit even without the light ones that already did, so they never delay it by more than the few still running once
 * it does, however many keep coming. Light ones start in order.
 */
function backfills(
	host: Host,
	readMemory: () => ReturnType<Host["memory"]>,
	own: Lease,
	head: Lease,
	ahead: Lease[],
	running: Lease[],
	now: number,
): boolean {
	if (!own.light || head.priority) return false;
	const lights = ahead.filter(({ light }) => light);
	const passed = running.filter(({ backfilled }) => backfilled);
	if (passed.length + lights.length >= backfillLimit(host.cpuBudget)) return false;

	const { total, available } = readMemory();
	if (headFitsWithoutBackfills(host, head, running, total, available)) return false;

	const { cpuBudget } = host;
	const cpusOf = ({ cpus }: Lease) => Math.min(cpus, cpuBudget);
	const starting = [own, ...lights];
	if (available - sum(running, residual) < sum(starting, ({ predictedBytes }) => predictedBytes)) return false;
	if (cpuBudget - sum(running, cpusOf) < sum(starting, cpusOf)) return false;
	const pressure = host.pressure();
	return pressure === null || !held(pressure, cpuBudget, running, now, ahead.length > 0);
}

/**
 * Whether work stalls for memory enough to hold more: a spike of half the 50% at which systemd-oomd kills by default,
 * or a lower level both averages hold.
 */
export function memorySaturated(pressure: Pressure | null): boolean {
	return (
		pressure !== null && "avg10" in pressure && (pressure.avg10 >= 25 || (pressure.avg10 >= 15 && pressure.avg60 >= 15))
	);
}

const NOTICES: Record<WaitReason, string> = {
	load: "waiting for CPU pressure to ease",
	memory: "waiting for free memory",
	queue: "waiting for free CPUs",
};

/** How `admit` waits, and what it reports. */
interface Admission extends LeaseRequest {
	waited: GateWaited;
	notice(wait: Wait): void;
}

class NeedsSample extends Error {
	constructor(readonly field: "memory" | "pressure" | "memoryPressure") {
		super(`needs host ${field}`);
	}
}

/**
 * Sample `host` outside any SQLite write lock and freeze those readings before `run` enters `BEGIN IMMEDIATE`.
 * Before sampling `memory()`, records each running lease's `currentRssBytes` and caps committed rows to those values
 * inside the lock so a concurrent `measure()` cannot double-count newly allocated RAM against a pre-growth `available`
 * reading. If the committed queue changes between sampling and the lock so an unsampled field is needed, the
 * transaction rolls back and this retries after sampling that field outside the lock.
 */
export function withHostSample<T>(
	ledger: LeaseLedger,
	host: Host,
	warm: (sampled: Host, preLeases: Lease[], now: number) => void,
	run: (sampled: Host, capLeases: (leases: Lease[]) => Lease[], sample: LedgerSample) => T,
): T {
	// Capture cpuBudget and idleFloor once outside BEGIN IMMEDIATE so os.cpus() never runs under the SQLite write lock.
	const { cpuBudget, idleFloor } = host;
	let sealed = false;
	let memory: ReturnType<Host["memory"]> | undefined;
	let pressure: Pressure | null | undefined;
	let memoryPressure: Pressure | null | undefined;
	let preSample: LedgerSample | undefined;
	let preSampleRss: Map<string, number> | undefined;
	const readPreSample = () => (preSample ??= ledger.preSample());
	const sampleMemory = () => {
		// Use raw rows (including dead owners about to transition to `reaping`) so a crashed scope keeps its recorded RSS.
		preSampleRss = new Map(readPreSample().raw.map((lease) => [lease.id, lease.currentRssBytes]));
		memory = host.memory();
	};
	const sampled: Host = {
		cpuBudget,
		idleFloor,
		memory() {
			if (memory !== undefined) return memory;
			if (sealed) throw new NeedsSample("memory");
			sampleMemory();
			return memory!;
		},
		pressure() {
			if (pressure !== undefined) return pressure;
			if (sealed) throw new NeedsSample("pressure");
			pressure = host.pressure();
			return pressure;
		},
		memoryPressure() {
			if (memoryPressure !== undefined) return memoryPressure;
			if (sealed) throw new NeedsSample("memoryPressure");
			memoryPressure = host.memoryPressure?.() ?? null;
			return memoryPressure;
		},
	};
	const capLeases = (leases: Lease[]): Lease[] => {
		if (preSampleRss === undefined) return leases;
		let changed = false;
		const capped = leases.map((lease) => {
			if (lease.currentRssBytes === 0) return lease;
			const prior = preSampleRss!.get(lease.id) ?? 0;
			if (lease.currentRssBytes <= prior) return lease;
			changed = true;
			return { ...lease, currentRssBytes: prior };
		});
		return changed ? capped : leases;
	};
	const initial = readPreSample();
	warm(sampled, initial.live, ledger.now());
	sealed = true;
	for (;;) {
		try {
			return run(sampled, capLeases, readPreSample());
		} catch (error) {
			if (!(error instanceof NeedsSample)) throw error;
			sealed = false;
			if (error.field === "memory") {
				preSample = undefined;
				sampleMemory();
			} else if (error.field === "pressure") {
				pressure = host.pressure();
			} else {
				memoryPressure = host.memoryPressure?.() ?? null;
			}
			sealed = true;
		}
	}
}

/** Wait in `ledger` until the host has room, adding the wait to `waited`; returns the lease to release. */
export async function admit(
	ledger: LeaseLedger,
	host: Host,
	signal: AbortSignal,
	{ waited, notice, ...request }: Admission,
): Promise<string> {
	signal.throwIfAborted();
	// On enqueue PSI alone can defer a command to its first poll. Each wait then supplies its own
	// sampling interval, even when several gates share this process.
	let currentHost = host;
	const queued = withHostSample(
		ledger,
		currentHost,
		(sampled, preLeases, now) => {
			const upgraded =
				request.agent === undefined
					? undefined
					: preLeases.find(({ id, kind }) => id === request.agent && kind === "agent");
			const prospective: Lease = {
				id: upgraded?.id ?? "",
				seq: upgraded?.seq ?? (preLeases.at(-1)?.seq ?? 0) + 1,
				kind: "command",
				state: "queued",
				host: "",
				bootId: null,
				pid: 0,
				pidStart: null,
				unit: request.unit,
				priority: request.priority,
				backfilled: false,
				light: request.light,
				parentId: request.parentId,
				inheritsParent: false,
				cpus: request.cpus,
				predictedBytes: request.predictedBytes,
				currentRssBytes: 0,
				createdAt: now,
				admittedAt: null,
				refreshedAt: now,
				reapStartedAt: null,
			};
			schedule(sampled, [...preLeases, prospective], prospective, now);
		},
		(sampled, cap, sample) =>
			ledger.enqueue(request, (leases, own, now) => schedule(sampled, cap(leases), own, now), sample),
	);
	const { id } = queued;
	try {
		for (
			let { wait } = queued;
			wait !== undefined;
			wait = withHostSample(
				ledger,
				currentHost,
				(sampled, preLeases, now) => {
					const own = preLeases.find((lease) => lease.id === id);
					if (own !== undefined) schedule(sampled, preLeases, own, now);
				},
				(sampled, cap, sample) =>
					ledger.poll(id, (leases, own, now) => schedule(sampled, cap(leases), own, now), sample),
			)
		) {
			notice(wait);
			const { reason } = wait;
			const since = performance.now();
			try {
				const pressure = await samplePressure(host, signal, admissionBackoff(wait.ahead));
				currentHost = {
					get cpuBudget() {
						return host.cpuBudget;
					},
					get idleFloor() {
						return host.idleFloor;
					},
					memory: () => host.memory(),
					memoryPressure: host.memoryPressure ? () => host.memoryPressure!() : undefined,
					pressure: () => pressure,
				};
			} finally {
				waited[reason] += performance.now() - since;
			}
		}
		return id;
	} catch (error) {
		ledger.release(id);
		throw error;
	}
}

/** Format `declared > usable` in human-readable units without rounding both sides to the same string. */
function formatMemoryPair(declared: number, usable: number): [string, string] {
	const format = (bytes: number, unit: number, label: string, digits: number) =>
		`${Number((bytes / unit).toFixed(digits))} ${label}`;
	for (const [unit, label, precisions] of [
		[2 ** 30, "GiB", [1, 2, 3]],
		[2 ** 20, "MiB", [0, 1, 2]],
		[2 ** 10, "KiB", [0, 1]],
	] as const) {
		if (declared < unit || (usable > 0 && usable < unit / 10)) continue;
		for (const digits of precisions) {
			const a = format(declared, unit, label, digits);
			const b = format(usable, unit, label, digits);
			if (a !== b) return [a, b];
		}
	}
	return [`${declared} B`, `${usable} B`];
}

/** Refuse an explicit memory declaration that exceeds what this host can ever offer. */
function refuseOversizedMemory(declared: number, { total, capped }: ReturnType<Host["memory"]>): void {
	if (declared <= total) return;
	const [requested, usable] = formatMemoryPair(declared, total);
	const limit = capped ? " (bounded by Linux cgroup memory.high/memory.max)" : "";
	throw new Refusal(
		`this command declares ${requested} of memory, but this host has ${usable} usable${limit}; ` +
			"lower the declared memory or run on a host with more usable memory",
	);
}

/**
 * What a command reserves on `host`: what it declares, else at least its default share. Explicit
 * memory above what the host has is refused; CPUs and learned peaks still clamp to the host.
 */
function sized(
	{ host = thisHost, cpus, memory, quick }: GateOptions,
	profile: MemoryProfile | undefined,
	say: GateRun["say"],
	hostMemory = host.memory(),
) {
	const { total } = hostMemory;
	if (memory !== undefined) refuseOversizedMemory(memory, hostMemory);
	const declaredLight = quick || (memory !== undefined && memory <= LIGHT_MEMORY);
	const baseline = declaredLight ? LIGHT_MEMORY : commandMemory(total);
	cpus ??= declaredLight ? LIGHT_CPUS : COMMAND_CPUS;
	if (memory === undefined) memory = Math.max(baseline, profiling(say, () => profile?.prediction(total)) ?? 0);
	if (cpus > host.cpuBudget)
		say(`quest gate: this command reserves ${cpus} CPUs, but the host has ${host.cpuBudget}, so it reserves them all`);
	return {
		baseline,
		reservation: {
			cpus: Math.min(cpus, host.cpuBudget),
			predictedBytes: Math.min(memory, total),
			light: declaredLight && memory <= LIGHT_MEMORY && cpus <= LIGHT_CPUS,
		},
	};
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A missing or unwritable profile never prevents admission or changes a command's status. */
function profiling<T>(say: GateRun["say"], action: () => T): T | undefined {
	try {
		return action();
	} catch (error) {
		say(`quest gate: cannot profile memory: ${message(error)}`);
	}
}

/** The program a gate runs, and its subcommand where it is one that logs may keep; never any other argument. */
export function commandName(command: string[]): string {
	const [program, sub] = unwrap(command).argv;
	const name = programName(program ?? "?");
	return [`${name} ${sub}`, name].find(isCommandName) ?? "?";
}

/** These subcommands mostly wait, finish quickly, or gate their own work. */
const UNGATED = new Set(["review", "check", "wait", "test"]);

/** The `quest` subcommand in `command` that runs without admission, if it is one. */
function ungatedSubcommand(command: string[]): string | undefined {
	const [program, ...args] = unwrap(command).argv;
	if (program === undefined || programName(program) !== "quest") return undefined;
	const [sub] = questCommand(args);
	return sub !== undefined && UNGATED.has(sub) ? sub : undefined;
}

/** How `gate` runs its command. */
interface GateOptions {
	/** Command budget in milliseconds, starting once it is admitted. */
	timeout?: number;
	/** The host's capacity; this host's when omitted. */
	host?: Host;
	/** Hold output back and print only this many trailing lines. */
	tail?: number;
	/** The CPUs it reserves, when not what a command is taken to use. */
	cpus?: number;
	/** The memory it reserves in bytes, likewise. */
	memory?: number;
	/** A quick task defaults to light reservations. This is distinct from declaring memory explicitly. */
	quick?: boolean;
	/** Local task identity, independent of telemetry attribution in the child environment. */
	profileKey?: string;
	/** The run this gate is part of, which `quest gate` alone has none of. */
	run?: GateRun;
}

/** How a longer run, such as `quest test`, gates one of its commands in its own process. */
export interface GateRun extends Required<Placement> {
	env: NodeJS.ProcessEnv;
	/** Claim a turn in the run's heavy queue if the final reservation rules out backfill. */
	heavy?(): Promise<void> | undefined;
	/** The run's cancellation of this command. The run follows signals and its parent itself. */
	cancel: Canceller;
	/** Prints one of the gate's own lines. */
	say(text: string): void;
	/** Called as the command starts, returning variables to add to its environment. */
	admitted(grant?: GateGrant): NodeJS.ProcessEnv;
	/** The checkout as `worktree` names it for repeated-failure notices. */
	tree(): string | null;
	/** Variables only the command gets, not what launches it; Windows only (see `SuperviseOptions`). */
	childEnv?: Record<string, string>;
}

/** CPU reservation context for a command admitted as part of a longer run. */
export interface GateGrant {
	grantedCpus: number;
	cpuBudget: number;
	backfilled?: boolean;
	leases: Lease[];
}

/** Prints one of a standalone gate's own lines. */
const toStderr = (text: string) => void process.stderr.write(`${text}\n`);

/** What one gate observed of its run, for its logs. */
interface Observed extends SuperviseMetrics {
	/** Wall-clock milliseconds when the command was admitted. */
	admitted?: number;
	waitReason?: WaitReason;
	waited: GateWaited;
	/** The checkout the command started on, unless repeated failures go untracked. */
	tree?: string | null;
}

/** Run from the CLI. A cancelled command reports its cancellation, and an expired one exits 124. */
export async function gate(command: string[], options: GateOptions = {}): Promise<number> {
	// An explicit reservation is the caller's call.
	const sub = options.cpus === undefined && options.memory === undefined ? ungatedSubcommand(command) : undefined;
	if (sub !== undefined) return ungated(command, options, sub);
	const host = options.host ?? thisHost;
	const initialMemory = options.memory !== undefined ? host.memory() : undefined;
	if (initialMemory !== undefined) refuseOversizedMemory(options.memory!, initialMemory);
	const { env = process.env, say = toStderr } = options.run ?? {};
	const ledger = new LeaseLedger({ env });
	// A nested gate runs inside the already admitted command, which its outermost gate logs. One whose lease this ledger
	// does not hold, as in a sandbox with process IDs of its own, stands alone.
	const enclosing = env[LEASE] ? ledger.running(env[LEASE])?.id : undefined;
	const nested = enclosing !== undefined;
	let started = Date.now();
	const consent = nested ? undefined : hostMetricsConsent(env);
	const waits = !nested && envSessions(env).length > 0;
	const measure = !nested && (consent !== undefined || waits);
	// Read now: the command may remove its own directory.
	const directory = options.run?.cwd ?? process.cwd();
	let source: ReturnType<typeof gateSource> | undefined;
	try {
		if (consent) source = gateSource(directory, env);
	} catch (error) {
		warnHostMetrics(error);
	}
	const own = options.run ? undefined : interrupts();
	const cancel = options.run?.cancel ?? own!;
	const observed: Observed = {
		waited: { load: 0, memory: 0, queue: 0 },
		cpuMs: null,
		peakMemBytes: null,
		peakRssBytes: null,
	};
	let profile: MemoryProfile | undefined;
	let status = 1; // What the CLI exits with for a gate's own failure.
	let failure: unknown;
	try {
		const unit = scopeUnit(env);
		if (unit || process.platform === "win32")
			profile = profiling(
				say,
				() => new MemoryProfile(env, directory, command, options.profileKey, source?.repository),
			);
		const { baseline, reservation } = sized(options, profile, say, initialMemory);
		const turn = reservation.light ? undefined : options.run?.heavy?.();
		if (turn) {
			// A whole suite can turn out heavier than declared. Reopen on use instead of holding two
			// database connections for every batch waiting behind the one in the host queue.
			ledger.close();
			if (profile) profiling(say, profile.close);
			await turn;
			// The log counts from asking the host for room, as for a batch that has yet to start.
			started = Date.now();
		}
		// The enclosing monitor already counts a nested standalone gate. A test batch has its own task identity.
		const learn = profile !== undefined && (!nested || options.run !== undefined);
		status = await gated(command, options, {
			env,
			cancel,
			nested,
			unit,
			admission: { ledger, enclosing, observed, say, reservation, measure: measure || learn },
		});
		if (learn && (!cancel.signal.aborted || cancel.signal.reason === EXPIRED))
			profiling(say, () => profile?.record(observed.peakRssBytes, status, baseline));
	} catch (error) {
		failure = error;
	} finally {
		ledger.close();
		own?.close();
		if (profile) profiling(say, profile.close);
	}
	const now = Date.now();
	const run = {
		kind: "gate" as const,
		command: commandName(command),
		start: isoTime(started),
		admitted: observed.admitted === undefined ? null : isoTime(observed.admitted),
		end: isoTime(now),
		waited: {
			load: Math.round(observed.waited.load),
			memory: Math.round(observed.waited.memory),
			queue: Math.round(observed.waited.queue),
		},
	};
	try {
		if (waits) logWait({ ...run, cpu: observed.cpuMs }, { cwd: directory, env });
	} catch (error) {
		// A cancelled run exits as it would have, logged or not.
		if (cancel.signal.aborted) say(`quest gate: ${message(error)}`);
		else {
			failure = failure === undefined ? error : new Error(`${message(failure)}; ${message(error)}`);
			status = 1;
		}
	}
	// Host metrics never change the command's outcome.
	if (consent && source) {
		const { waitReason = null } = observed;
		const logged = {
			...run,
			...source,
			...UNMEASURED,
			cpuMs: observed.cpuMs,
			peakMemBytes: observed.peakMemBytes,
			waitReason,
			exit: status,
			cancelled: cancel.signal.aborted,
		};
		await consent(() => logHostRun(logged, now, env)).catch(warnHostMetrics);
	}
	if (failure !== undefined) throw failure;
	// A command cancelled for another reason than its deadline neither passed nor failed.
	if (observed.tree !== undefined && (!cancel.signal.aborted || cancel.signal.reason === EXPIRED)) {
		try {
			const { childEnv } = options.run ?? {};
			// Tasks may share a script and differ only in the environment each declares.
			const identity = childEnv === undefined ? command : [JSON.stringify(childEnv), ...command];
			const notice = await repeated(identity, directory, observed.tree, status, { env });
			if (notice !== undefined) say(`quest gate: ${notice}`);
		} catch (error) {
			say(`quest gate: cannot track repeated failures: ${message(error)}`);
		}
	}
	return status;
}

/** Supervise Quest's own `sub` at once, with no lease, profile, or log. */
async function ungated(command: string[], options: GateOptions, sub: string): Promise<number> {
	const { env = process.env, say = toStderr } = options.run ?? {};
	const reason = sub === "test" ? "each task gates itself" : "not CPU-bound";
	say(`quest gate: running \`quest ${sub}\` ungated (${reason})`);
	const own = options.run ? undefined : interrupts();
	try {
		const cancel = options.run?.cancel ?? own!;
		// Only the ledger could tell an enclosing gate that is gone, which this never opens.
		// For test, leave both the default deadline and the niceness adjustment to the individual task gates.
		return await gated(command, options, {
			env: sub === "test" && options.timeout !== undefined ? { ...env, [BOUNDED]: "1" } : env,
			cancel,
			nested: Boolean(env[LEASE]) || sub === "test",
			unit: scopeUnit(env),
		});
	} finally {
		own?.close();
	}
}

/** What `gate` settled before running its command. */
interface Gated extends Pick<GateRun, "env" | "cancel"> {
	/** Whether another gate handles the default deadline and priority. */
	nested: boolean;
	unit?: string;
	/** How the command waits for room and is logged, or absent for one that runs at once. */
	admission?: Pick<GateRun, "say"> & {
		ledger: LeaseLedger;
		/** The lease of the gate around this one, if any, which already logs, prioritizes, and bounds the command. */
		enclosing: string | undefined;
		observed: Observed;
		reservation: ReturnType<typeof sized>["reservation"];
		/** Whether the logs or the memory profile consume metrics after the command exits. */
		measure: boolean;
	};
}

/** The CPUs a running lease runs on: its enclosing holder's folded reservation when inherited, else its own. */
function effectiveCpus(leases: Lease[], id: string, own: number, cpuBudget: number): number {
	const holder = reservations(leases)(id);
	const folded = holder && commands(leases).find((lease) => lease.id === holder.id);
	return Math.min(folded?.cpus ?? own, cpuBudget);
}

/** Admit the command if it needs it, then run it under its deadline, noting what the logs need in `observed`. */
async function gated(
	command: string[],
	{ host = thisHost, timeout, tail, run }: GateOptions,
	{ env, cancel, nested, unit, admission }: Gated,
): Promise<number> {
	const priority = env[PRIORITY] === "1";
	const parent = process.ppid;
	let grace: ReturnType<typeof setTimeout> | undefined;
	const stop = (reason: symbol) => {
		// Armed before the command hears of it, and kept armed even if the command exits before its descendants.
		grace ??= setTimeout(() => cancel.force(reason), CANCEL_GRACE);
		cancel.stop(reason);
	};
	const watcher = run
		? undefined
		: setInterval(() => {
				if (!parentRuns(parent)) stop(PARENT_EXITED);
			}, POLL_MS);
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let lease: string | undefined;
	let cpus: number | undefined;
	let started = false;
	try {
		let grant: GateGrant | undefined;
		let usage: Pick<SuperviseOptions, "onUsage" | "onMetrics"> = {};
		if (admission) {
			const { ledger, enclosing, observed, say, reservation, measure } = admission;
			const id = await admit(ledger, host, cancel.signal, {
				unit: unit ?? null,
				priority,
				parentId: enclosing ?? null,
				agent: env[ADMIT_LEASE],
				...reservation,
				waited: observed.waited,
				notice: notices(observed, say),
			});
			lease = id;
			started = true;
			const leases = ledger.leases();
			const active = leases.find((entry) => entry.id === id && entry.kind === "command" && entry.state === "running");
			const inheritsParent = active?.inheritsParent ?? false;
			const backfilled = active?.backfilled ?? false;
			cpus = inheritsParent ? effectiveCpus(leases, id, reservation.cpus, host.cpuBudget) : reservation.cpus;
			observed.admitted = Date.now();
			// CI runs each command once, with nobody to advise, and an enclosing gate tracks a `quest gate` nested in it.
			if (gateContext(env) === undefined && (run || !nested))
				observed.tree = run ? run.tree() : worktree(process.cwd());
			grant = {
				grantedCpus: reservation.cpus,
				cpuBudget: host.cpuBudget,
				backfilled,
				// A run dividing an explicit worker budget needs no lease read.
				get leases() {
					return ledger.snapshot();
				},
			};
			usage = {
				onUsage: inheritsParent ? undefined : (bytes) => ledger.measure(id, bytes),
				onMetrics: measure ? (metrics) => void Object.assign(observed, metrics) : undefined,
			};
		} else {
			cancel.signal.throwIfAborted();
			started = true;
		}
		if (!nested && env[BOUNDED] !== "1") timeout ??= DEFAULT_TIMEOUT;
		if (timeout !== undefined) deadline = setTimeout(() => stop(EXPIRED), timeout);
		const inner: NodeJS.ProcessEnv = { ...env, ...run?.admitted(grant) };
		if (lease !== undefined) {
			inner[LEASE] = lease;
			if (cpus !== undefined) inner[CPUS] = String(cpus);
			inner.QUEST_GATE_COMMAND = commandName(command).split(" ")[0];
		}
		// mbx otherwise takes its configured priority, which agents' hosts may lower.
		if (priority) inner.MBX_SCHEDULER_PRIORITY ??= "normal";
		const status = await tailed(tail, (output) =>
			supervise(command, inner, cancel, {
				cwd: run?.cwd,
				output: output === undefined ? run?.output : undefined,
				outputFile: output,
				childEnv: run?.childEnv,
				nested,
				unit,
				timeout,
				...usage,
			}),
		);
		if (!cancel.signal.aborted) return status;
	} catch (error) {
		// Only a command that has yet to start ends in an error by being cancelled.
		if (!cancel.signal.aborted || started) throw error;
	} finally {
		if (lease !== undefined) admission?.ledger.release(lease);
		clearInterval(watcher);
		clearTimeout(deadline);
		clearTimeout(grace);
	}
	return cancel.signal.reason === EXPIRED ? 124 : cancelled(cancel.signal);
}

/** Run `work` with a file for its output, printing the last `lines` of it however the run ends, or without one. */
async function tailed(lines: number | undefined, work: (output?: number) => Promise<number>): Promise<number> {
	if (lines === undefined) return work();
	const directory = mkdtempSync(join(tmpdir(), "quest-gate-"));
	try {
		// Appending, so a command that reopens and truncates /dev/stderr leaves no hole before its next line.
		const output = openSync(join(directory, "output"), "a+");
		try {
			return await work(output);
		} finally {
			process.stdout.write(lastLines(output, lines));
			closeSync(output);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** The last `lines` lines of the open `file`, read back from its end, since a build's output may not fit in memory. */
function lastLines(file: number, lines: number): Buffer {
	const chunks: Buffer[] = [];
	let found = 0;
	for (let end = fstatSync(file).size; end > 0; ) {
		const chunk = Buffer.alloc(Math.min(end, 64 * 1024));
		readSync(file, chunk, 0, chunk.length, end - chunk.length);
		// The newline that ends the file starts no line after it.
		let at = chunks.length === 0 && chunk.at(-1) === 10 ? chunk.length - 1 : chunk.length;
		while (at > 0) {
			at = chunk.lastIndexOf(10, at - 1);
			if (at >= 0 && ++found === lines) return Buffer.concat([chunk.subarray(at + 1), ...chunks]);
		}
		chunks.unshift(chunk);
		end -= chunk.length;
	}
	return Buffer.concat(chunks);
}

/** Print each reason a gate waits for, again only when its place changes, so a caller can tell a draining queue from a hang. */
function notices(observed: Observed, say: GateRun["say"]): (wait: Wait) => void {
	const shown = new Map<WaitReason, number>();
	return ({ reason, ahead, running }) => {
		observed.waitReason ??= reason;
		if (shown.get(reason) === ahead) return;
		shown.set(reason, ahead);
		say(`quest gate: ${NOTICES[reason]} (${ahead} waiting ahead, ${running} running)`);
	};
}

/** Whether the gate's caller still runs. POSIX reparents orphans; Windows keeps the dead parent's PID. */
function parentRuns(parent: number): boolean {
	if (process.platform !== "win32") return process.ppid === parent;
	try {
		process.kill(parent, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}
