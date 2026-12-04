// The opted-in host sampler and uploader the record sender runs. Every minute it reads the host's counters (on Linux
// from /proc and /sys alone, starting no process), adds them to the current UTC clock hour, and once that hour ends
// queues its rollup, with the gate runs, admission waits, and cache savings logged since, for the ingest server's
// `POST /ingest/host-metrics`. Queued uploads keep through an outage until a week old.
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, cpus, freemem, homedir, loadavg, totalmem } from "node:os";
import { join } from "node:path";

import {
	type CgroupPrefixes,
	CONFIGURED_GROUPS,
	type GroupUsage,
	HOST_METRICS_LIMITS,
	INGEST,
	type HostLogEntry,
	type HostMetricsUpload,
	type HostPressure,
	type HostRollup,
	type HostSpec,
	WORKLOAD_GROUPS,
	type WorkloadGroup,
	classifyCgroup,
	emptyHostMetrics,
	freshHostMetrics,
	parseHostLogEntry,
	parseHostMetrics,
} from "@kixel-ai/quest-core/core";
import { agentsDirectory, pendingAgents } from "./admission";
import { cacheSavingsDirectory } from "./cache-savings";
import { claimDirectory, fileHost, gateSlots } from "./gate";
import { stateDirectory } from "./send";
import { cgroupPrefixes, hostMetricsConsent, hostMetricsEnabled } from "./telemetry-config";
import { INGEST_TOKEN, INGEST_URL, ingestTarget } from "./tokens";
import { logDays, logDirectory } from "./waits";

/** How often the host is sampled. */
export const SAMPLE_INTERVAL = 60_000;

/** The longest gap between two samples whose counter deltas still count, so a suspended host's backlog is dropped. */
const MAX_GAP = 5 * 60_000;

/** How often the cache sizes are read again. */
const CACHE_INTERVAL = 24 * 3_600_000;

const HOUR = 3_600_000;
const MIN_BACKOFF = 60_000;
const MAX_BACKOFF = 6 * HOUR;

/** Linux's `/proc/stat` counts in USER_HZ, which is 100 on every architecture. */
const TICK_MS = 10;
const SECTOR = 512;

/** Tunnel and overlay interfaces, kept apart from physical NICs. */
const OVERLAY = /^(?:tailscale|wg|utun|tun|zt|nebula)/;

/** The PSI resources and kinds a rollup reports. */
const PSI_KEYS = ["cpuSome", "cpuFull", "memSome", "memFull", "ioSome", "ioFull"] as const;
type Pressure = HostPressure;

/** A pressure record with each key's value from `value`. */
function eachPressure(value: (key: (typeof PSI_KEYS)[number]) => number): Pressure {
	const out = {} as Pressure;
	for (const key of PSI_KEYS) out[key] = value(key);
	return out;
}

/** The running agents and gated commands the admission ledgers hold. */
export interface Slots {
	agents: number;
	gates: number;
	queued: number;
}

/** What sampling and posting need, replaceable in tests. */
export interface HostMetricsDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof globalThis.fetch;
	now(): number;
	sleep(ms: number): Promise<unknown>;
	/** The name this host's series is filed under. */
	host: string;
	platform: NodeJS.Platform;
	/** Where `/proc` and `/sys` sit: `/` on a real host. */
	root: string;
	slots(): Slots;
	/** The Nix store's total NAR size from its database, or null where it has none or cannot read it. */
	nixStoreBytes(): Promise<number | null>;
}

/** One cgroup that starts a workload group, as read at one sample; counters are cumulative and null when absent. */
interface CgroupReading {
	group: WorkloadGroup;
	/** The nearest enclosing cgroup that starts a group, or null for the root. */
	parent: string | null;
	cpuUs: number | null;
	memBytes: number | null;
	ioRead: number | null;
	ioWrite: number | null;
	/** Stall time in µs; null for the root, whose pressure is the host's. */
	psi: Pressure | null;
}

interface Interface {
	overlay: boolean;
	rx: number;
	tx: number;
	rxDrops: number;
	txDrops: number;
}

/** One reading of the host. Counters are cumulative; null marks what the OS does not expose. */
export interface Sample {
	at: number;
	/** The boot time, so an interval spanning a reboot is dropped; null where the OS does not say. */
	boot: number | null;
	cpu: { user: number; system: number; iowait: number | null; idle: number; steal: number | null };
	load1m: number | null;
	memUsed: number;
	memAvail: number;
	swapUsed: number | null;
	majorFaults: number | null;
	oomKills: number | null;
	/** Host-wide stall time in µs. */
	psi: Pressure | null;
	disks: Record<string, { read: number; write: number; ioTimeMs: number }> | null;
	diskFree: number | null;
	diskTotal: number | null;
	interfaces: Record<string, Interface> | null;
	cgroups: Record<string, CgroupReading> | null;
	/** The configured cgroup prefixes `cgroups` was classified by, so a change of them is not read as new cgroups. */
	prefixes?: string;
	slots: Slots;
}

interface GroupTotals {
	cpuMs: number;
	memSum: number;
	memMax: number;
	ioRead: number | null;
	ioWrite: number | null;
	psi: Pressure | null;
}

/** The hour being rolled up, kept on disk between samples so a restarted sender continues it. */
export interface Bucket {
	start: number;
	samples: number;
	cpu: Sample["cpu"];
	load: { sum: number; count: number; max: number } | null;
	/** The samples that read cgroups, which group memory means divide by. */
	cgroupSamples: number;
	groups: Partial<Record<WorkloadGroup, GroupTotals>> | null;
	memUsed: number[];
	memAvailMin: number;
	swapMax: number | null;
	majorFaults: number | null;
	oomKills: number | null;
	psi: Pressure | null;
	diskFreeMin: number | null;
	diskTotal: number | null;
	diskRead: number | null;
	diskWrite: number | null;
	diskIoTimeMs: number | null;
	network: NonNullable<HostRollup["network"]> | null;
	slots: HostRollup["slots"];
	caches: HostRollup["disk"]["caches"];
}

interface Cursor {
	day: string;
	offset: number;
}

interface SamplerState {
	prev: Sample | null;
	bucket: Bucket | null;
	caches: { at: number; questTasksBytes: number | null; nixStoreBytes: number | null } | null;
	cursors: Partial<Record<"host-runs" | "cache-savings", Cursor>>;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Where the sampler keeps its state and queues, which opting out of host metrics removes. */
export const metricsDirectory = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "host-metrics");
const statePath = (env: NodeJS.ProcessEnv) => join(metricsDirectory(env), "sampler.json");
// Kept per ingest URL, so an upload built for a test server is never posted to production, nor the reverse.
const destination = (env: NodeJS.ProcessEnv, url: string) => join(metricsDirectory(env), digest(url));
const queuePath = (env: NodeJS.ProcessEnv, url: string) => join(destination(env, url), "pending");
const retryPath = (env: NodeJS.ProcessEnv, url: string) => join(destination(env, url), "retry.json");
const refusedPath = (env: NodeJS.ProcessEnv, url: string, token: string) =>
	join(metricsDirectory(env), "refused", digest(`${url}\0${token}`));

function writeAtomic(path: string, text: string): void {
	const draft = `${path}.${process.pid}.tmp`;
	writeFileSync(draft, text, { mode: 0o600 });
	renameSync(draft, path);
}

function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** A file's text, or undefined when it or its kernel feature is absent. */
function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (
			["ENOENT", "ENOTDIR", "ENODEV", "EOPNOTSUPP", "EACCES"].includes(
				(error as NodeJS.ErrnoException).code ?? "",
			)
		)
			return undefined;
		throw error;
	}
}

const whole = (text: string | undefined): number | null => {
	if (text === undefined || !/^\d+$/.test(text)) return null;
	const n = Number(text);
	return Number.isSafeInteger(n) ? n : null;
};

/** The `key value` fields of a file such as `/proc/vmstat` or `cpu.stat`. */
function fields(text: string | undefined): Map<string, number> {
	const map = new Map<string, number>();
	for (const line of text?.split("\n") ?? []) {
		const [key, value] = line.trim().split(/[\s:]+/);
		const n = whole(value);
		if (key && n !== null) map.set(key, n);
	}
	return map;
}

/** A pressure file's `some` and `full` totals in µs, or null when the kernel keeps none. A missing `full` reads 0. */
function pressure(text: string | undefined): { some: number; full: number } | null {
	if (text === undefined) return null;
	const total = (kind: string) => whole(new RegExp(`^${kind} .*\\btotal=(\\d+)`, "m").exec(text)?.[1]);
	const some = total("some");
	return some === null ? null : { some, full: total("full") ?? 0 };
}

function pressures(read: (resource: string) => string | undefined): Pressure | null {
	const cpu = pressure(read("cpu"));
	const mem = pressure(read("memory"));
	const io = pressure(read("io"));
	if (cpu === null || mem === null || io === null) return null;
	return {
		cpuSome: cpu.some,
		cpuFull: cpu.full,
		memSome: mem.some,
		memFull: mem.full,
		ioSome: io.some,
		ioFull: io.full,
	};
}

/** The bytes `io.stat` says a cgroup read and wrote, summed over its devices. */
function ioStat(text: string | undefined): { read: number; write: number } | null {
	if (text === undefined) return null;
	let read = 0;
	let write = 0;
	for (const line of text.split("\n")) {
		read += whole(/\brbytes=(\d+)/.exec(line)?.[1]) ?? 0;
		write += whole(/\bwbytes=(\d+)/.exec(line)?.[1]) ?? 0;
	}
	return { read, write };
}

/** A cgroup's memory less the inactive file cache the kernel reclaims first, as available memory counts it free. */
function heldMemory(read: (file: string) => string | undefined): number | null {
	const current = whole(read("memory.current"));
	if (current === null) return null;
	return Math.max(0, current - (fields(read("memory.stat")).get("inactive_file") ?? 0));
}

/**
 * The cgroups that start a workload group, walking the cgroup v2 tree under `root` by directory listings alone and
 * reading counters only where a group starts; null without cgroup v2. The root has no `memory.current`, so it reads
 * `host.memBytes`, the host's memory in use (total less available), and on a kernel whose root lacks `cpu.stat`,
 * `host.cpuUs`, the host's busy CPU from `/proc/stat`.
 */
export function readCgroups(
	root: string,
	prefixes: CgroupPrefixes,
	host: { memBytes: number; cpuUs: number },
): Record<string, CgroupReading> | null {
	const mount = join(root, "sys", "fs", "cgroup");
	if (readText(join(mount, "cgroup.controllers")) === undefined) return null;
	const found: Record<string, CgroupReading> = {};
	const walk = (path: string, inherited: WorkloadGroup | null, parent: string | null) => {
		const dir = path === "/" ? mount : join(mount, path);
		const own = classifyCgroup(path, prefixes);
		let group = inherited;
		let start = parent;
		if (own !== null && own !== inherited) {
			const read = (file: string) => readText(join(dir, file))?.trim();
			const usage = fields(read("cpu.stat")).get("usage_usec");
			// A cgroup removed since its listing has no counters left, and its use rolls into its parent's.
			if (usage === undefined && path !== "/") return;
			const cpuUs = usage ?? host.cpuUs;
			const io = ioStat(read("io.stat"));
			found[path] = {
				group: own,
				parent,
				cpuUs,
				memBytes: path === "/" ? host.memBytes : heldMemory(read),
				ioRead: io?.read ?? null,
				ioWrite: io?.write ?? null,
				psi: path === "/" ? null : pressures((resource) => read(`${resource}.pressure`)),
			};
			group = own;
			start = path;
		}
		let entries: string[];
		try {
			entries = readdirSync(dir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name);
		} catch (error) {
			if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
			throw error;
		}
		for (const name of entries) walk(path === "/" ? `/${name}` : `${path}/${name}`, group, start);
	};
	walk("/", null, null);
	return found;
}

/** The filesystem holding Quest's caches: its free and total bytes. */
function diskSpace(env: NodeJS.ProcessEnv): { free: number; total: number } | null {
	for (const path of [env.XDG_CACHE_HOME || join(homedir(), ".cache"), homedir()]) {
		try {
			const { bavail, blocks, bsize } = statfsSync(path);
			return { free: Number(bavail) * Number(bsize), total: Number(blocks) * Number(bsize) };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			if (["ENOSYS", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
			throw error;
		}
	}
	return null;
}

/** Read the host now: on Linux from `/proc` and `/sys` under `deps.root`, elsewhere what Node's `os` reports. */
export function readSample(deps: HostMetricsDependencies, at: number): Sample {
	const space = diskSpace(deps.env);
	const slots = deps.slots();
	if (deps.platform !== "linux") {
		const times = cpus().reduce(
			(sum, { times }) => ({
				user: sum.user + times.user + times.nice,
				system: sum.system + times.sys + times.irq,
				idle: sum.idle + times.idle,
			}),
			{ user: 0, system: 0, idle: 0 },
		);
		return {
			at,
			boot: null,
			cpu: { ...times, iowait: null, steal: null },
			// Windows reports no load average, only zeros.
			load1m: deps.platform === "win32" ? null : loadavg()[0]!,
			memUsed: totalmem() - freemem(),
			memAvail: freemem(),
			swapUsed: null,
			majorFaults: null,
			oomKills: null,
			psi: null,
			disks: null,
			diskFree: space?.free ?? null,
			diskTotal: space?.total ?? null,
			interfaces: null,
			cgroups: null,
			slots,
		};
	}
	const proc = (file: string) => readText(join(deps.root, "proc", file));
	const stat = proc("stat");
	const line = stat?.split("\n").find((each) => each.startsWith("cpu "));
	if (line === undefined) throw new Error(`cannot read ${join(deps.root, "proc", "stat")}`);
	const [user, nice, system, idle, iowait, irq, softirq, steal] = line
		.trim()
		.split(/\s+/)
		.slice(1)
		.map((n) => Number(n) * TICK_MS);
	const boot = whole(/^btime (\d+)$/m.exec(stat ?? "")?.[1]);
	const meminfo = fields(proc("meminfo"));
	const kb = (key: string) => {
		const value = meminfo.get(key);
		if (value === undefined) throw new Error(`${join(deps.root, "proc", "meminfo")} lacks ${key}`);
		return value * 1024;
	};
	const memTotal = kb("MemTotal");
	const memAvail = kb("MemAvailable");
	const vmstat = fields(proc("vmstat"));
	const disks: Sample["disks"] = {};
	for (const each of (proc("diskstats") ?? "").split("\n")) {
		const parts = each.trim().split(/\s+/);
		const name = parts[2];
		// Only whole physical disks, so partitions, device-mapper, loop, and zram devices are not counted twice.
		if (name === undefined || parts.length < 14 || !existsSync(join(deps.root, "sys", "block", name, "device")))
			continue;
		disks[name] = {
			read: Number(parts[5]) * SECTOR,
			write: Number(parts[9]) * SECTOR,
			ioTimeMs: Number(parts[12]),
		};
	}
	const interfaces: Sample["interfaces"] = {};
	for (const each of (proc("net/dev") ?? "").split("\n").slice(2)) {
		const [label, counters] = each.split(":");
		const name = label?.trim();
		if (!name || counters === undefined || name === "lo") continue;
		const overlay = OVERLAY.test(name);
		// Bridges and virtual pairs relay traffic a physical NIC or tunnel also counts.
		if (!overlay && !existsSync(join(deps.root, "sys", "class", "net", name, "device"))) continue;
		const n = counters.trim().split(/\s+/).map(Number);
		interfaces[name] = { overlay, rx: n[0]!, tx: n[8]!, rxDrops: n[3]!, txDrops: n[11]! };
	}
	const loadText = proc("loadavg");
	const prefixes = cgroupPrefixes(deps.env);
	return {
		at,
		boot,
		cpu: {
			user: user! + nice!,
			system: system! + (irq ?? 0) + (softirq ?? 0),
			iowait: iowait ?? null,
			idle: idle!,
			steal: steal ?? null,
		},
		load1m: loadText === undefined ? null : Number(loadText.split(" ")[0]),
		memUsed: memTotal - memAvail,
		memAvail,
		swapUsed: meminfo.has("SwapTotal") ? kb("SwapTotal") - kb("SwapFree") : null,
		majorFaults: vmstat.get("pgmajfault") ?? null,
		oomKills: vmstat.get("oom_kill") ?? null,
		psi: pressures((resource) => proc(join("pressure", resource))),
		disks,
		diskFree: space?.free ?? null,
		diskTotal: space?.total ?? null,
		interfaces,
		cgroups: readCgroups(deps.root, prefixes, {
			memBytes: memTotal - memAvail,
			cpuUs: (user! + nice! + system! + (irq ?? 0) + (softirq ?? 0)) * 1000,
		}),
		prefixes: JSON.stringify(prefixes),
		slots,
	};
}

/** `after - before`, or null when either is absent or the counter went back, as a recreated cgroup's does. */
const delta = (before: number | null | undefined, after: number | null | undefined): number | null =>
	before == null || after == null || after < before ? null : after - before;

/** Add two optional readings: absent only when both are. */
const add = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : a + b);
const max = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));
const min = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));

function addPressure(a: Pressure | null, b: Pressure | null): Pressure | null {
	if (a === null) return b;
	if (b === null) return a;
	return eachPressure((key) => a[key] + b[key]);
}

function pressureDelta(before: Pressure | null | undefined, after: Pressure | null): Pressure | null {
	if (before == null || after === null) return null;
	const out = {} as Pressure;
	for (const key of PSI_KEYS) {
		const d = delta(before[key], after[key]);
		if (d === null) return null;
		out[key] = d;
	}
	return out;
}

/** Whether two consecutive samples bound an interval whose counter deltas count: same boot, in order, no long gap. */
function counts(prev: Sample | null, cur: Sample): prev is Sample {
	if (prev === null || prev.boot !== cur.boot || cur.at <= prev.at || cur.at - prev.at > MAX_GAP) return false;
	// Where no boot time is known, a CPU counter that went back marks the reboot.
	return (["user", "system", "idle"] as const).every((key) => cur.cpu[key] >= prev.cpu[key]);
}

/**
 * Each workload group's exclusive CPU and I/O over the interval, and its stall time. A cgroup's own use is its delta
 * less its nested groups' deltas, so a nested cgroup that ended in the interval leaves its last use to its parent; one
 * that started counts all it used.
 */
function groupDeltas(
	prev: Record<string, CgroupReading>,
	cur: Record<string, CgroupReading>,
): Partial<Record<WorkloadGroup, Omit<GroupTotals, "memSum" | "memMax">>> {
	const own = (path: string, key: "cpuUs" | "ioRead" | "ioWrite"): number | null => {
		const reading = cur[path]![key];
		if (reading === null) return null;
		const before = prev[path]?.group === cur[path]!.group ? prev[path]![key] : undefined;
		return delta(before ?? 0, reading) ?? reading;
	};
	const out: Partial<Record<WorkloadGroup, Omit<GroupTotals, "memSum" | "memMax">>> = {};
	for (const [path, reading] of Object.entries(cur)) {
		const children = Object.keys(cur).filter((each) => cur[each]!.parent === path);
		const exclusive = (key: "cpuUs" | "ioRead" | "ioWrite") => {
			const total = own(path, key);
			if (total === null) return null;
			return Math.max(0, total - children.reduce((sum, child) => sum + (own(child, key) ?? 0), 0));
		};
		const totals = (out[reading.group] ??= { cpuMs: 0, ioRead: null, ioWrite: null, psi: null });
		totals.cpuMs += (exclusive("cpuUs") ?? 0) / 1000;
		totals.ioRead = add(totals.ioRead, exclusive("ioRead"));
		totals.ioWrite = add(totals.ioWrite, exclusive("ioWrite"));
		const stalled = pressureDelta(prev[path]?.psi, reading.psi);
		if (stalled !== null) totals.psi = addPressure(totals.psi, stalled);
	}
	return out;
}

/** Each workload group's memory now, exclusive of its nested groups. */
function groupMemory(cur: Record<string, CgroupReading>): Partial<Record<WorkloadGroup, number>> {
	const out: Partial<Record<WorkloadGroup, number>> = {};
	for (const [path, reading] of Object.entries(cur)) {
		if (reading.memBytes === null) continue;
		const nested = Object.values(cur)
			.filter((each) => each.parent === path)
			.reduce((sum, child) => sum + (child.memBytes ?? 0), 0);
		out[reading.group] = (out[reading.group] ?? 0) + Math.max(0, reading.memBytes - nested);
	}
	return out;
}

const hourOf = (at: number) => Math.floor(at / HOUR) * HOUR;

function emptyBucket(start: number, caches: Bucket["caches"]): Bucket {
	return {
		start,
		samples: 0,
		cpu: { user: 0, system: 0, iowait: null, idle: 0, steal: null },
		load: null,
		cgroupSamples: 0,
		groups: null,
		memUsed: [],
		memAvailMin: Number.MAX_SAFE_INTEGER,
		swapMax: null,
		majorFaults: null,
		oomKills: null,
		psi: null,
		diskFreeMin: null,
		diskTotal: null,
		diskRead: null,
		diskWrite: null,
		diskIoTimeMs: null,
		network: null,
		slots: { activeAgentsMax: 0, activeGatesMax: 0, queuedGatesMax: 0 },
		caches,
	};
}

/** Add `cur` to `bucket`: its readings always, and the deltas since `prev` when the two bound a counted interval. */
export function accumulate(bucket: Bucket, prev: Sample | null, cur: Sample): void {
	bucket.samples++;
	if (cur.load1m !== null)
		bucket.load = {
			sum: (bucket.load?.sum ?? 0) + cur.load1m,
			count: (bucket.load?.count ?? 0) + 1,
			max: Math.max(bucket.load?.max ?? 0, cur.load1m),
		};
	bucket.memUsed.push(cur.memUsed);
	bucket.memAvailMin = Math.min(bucket.memAvailMin, cur.memAvail);
	bucket.swapMax = max(bucket.swapMax, cur.swapUsed);
	bucket.diskFreeMin = min(bucket.diskFreeMin, cur.diskFree);
	bucket.diskTotal = cur.diskTotal ?? bucket.diskTotal;
	bucket.slots = {
		activeAgentsMax: Math.max(bucket.slots.activeAgentsMax, cur.slots.agents),
		activeGatesMax: Math.max(bucket.slots.activeGatesMax, cur.slots.gates),
		queuedGatesMax: Math.max(bucket.slots.queuedGatesMax, cur.slots.queued),
	};
	if (cur.cgroups !== null) {
		bucket.cgroupSamples++;
		bucket.groups ??= {};
		for (const [group, bytes] of Object.entries(groupMemory(cur.cgroups)) as [WorkloadGroup, number][]) {
			const totals = (bucket.groups[group] ??= {
				cpuMs: 0,
				memSum: 0,
				memMax: 0,
				ioRead: null,
				ioWrite: null,
				psi: null,
			});
			totals.memSum += bytes;
			totals.memMax = Math.max(totals.memMax, bytes);
		}
	}
	if (!counts(prev, cur)) return;
	for (const key of ["user", "system", "idle"] as const) bucket.cpu[key] += cur.cpu[key] - prev.cpu[key];
	bucket.cpu.iowait = add(bucket.cpu.iowait, delta(prev.cpu.iowait, cur.cpu.iowait));
	bucket.cpu.steal = add(bucket.cpu.steal, delta(prev.cpu.steal, cur.cpu.steal));
	bucket.majorFaults = add(bucket.majorFaults, delta(prev.majorFaults, cur.majorFaults));
	bucket.oomKills = add(bucket.oomKills, delta(prev.oomKills, cur.oomKills));
	const stalled = pressureDelta(prev.psi, cur.psi);
	if (stalled !== null) bucket.psi = addPressure(bucket.psi, stalled);
	if (cur.disks !== null && prev.disks !== null) {
		for (const [name, disk] of Object.entries(cur.disks)) {
			const before = prev.disks[name];
			bucket.diskRead = add(bucket.diskRead, delta(before?.read, disk.read) ?? 0);
			bucket.diskWrite = add(bucket.diskWrite, delta(before?.write, disk.write) ?? 0);
			bucket.diskIoTimeMs = add(bucket.diskIoTimeMs, delta(before?.ioTimeMs, disk.ioTimeMs) ?? 0);
		}
	}
	if (cur.interfaces !== null && prev.interfaces !== null) {
		const network = (bucket.network ??= {
			overlayRxBytes: 0,
			overlayTxBytes: 0,
			physicalRxBytes: 0,
			physicalTxBytes: 0,
			rxDrops: 0,
			txDrops: 0,
		});
		for (const [name, link] of Object.entries(cur.interfaces)) {
			const before = prev.interfaces[name];
			// An interface that came up or was recreated in the interval has no baseline yet.
			if (before === undefined || before.overlay !== link.overlay) continue;
			const rx = delta(before.rx, link.rx) ?? 0;
			const tx = delta(before.tx, link.tx) ?? 0;
			if (link.overlay) {
				network.overlayRxBytes += rx;
				network.overlayTxBytes += tx;
			} else {
				network.physicalRxBytes += rx;
				network.physicalTxBytes += tx;
			}
			network.rxDrops += delta(before.rxDrops, link.rxDrops) ?? 0;
			network.txDrops += delta(before.txDrops, link.txDrops) ?? 0;
		}
	}
	// Under changed prefixes a cgroup that starts a group anew has no baseline, so its lifetime use is not one interval's.
	if (cur.cgroups !== null && prev.cgroups !== null && cur.prefixes === prev.prefixes) {
		bucket.groups ??= {};
		for (const [group, totals] of Object.entries(groupDeltas(prev.cgroups, cur.cgroups)) as [
			WorkloadGroup,
			Omit<GroupTotals, "memSum" | "memMax">,
		][]) {
			const into = (bucket.groups[group] ??= {
				cpuMs: 0,
				memSum: 0,
				memMax: 0,
				ioRead: null,
				ioWrite: null,
				psi: null,
			});
			into.cpuMs += totals.cpuMs;
			into.ioRead = add(into.ioRead, totals.ioRead);
			into.ioWrite = add(into.ioWrite, totals.ioWrite);
			into.psi = addPressure(into.psi, totals.psi);
		}
	}
}

/** The groups every cgroup rollup lists, even at zero; `agents`, `ci`, and `land` only with a configured prefix or a cgroup. */
const BUILT_IN_GROUPS: readonly WorkloadGroup[] = ["gated", "worktree", "nix", "sender", "other"];

/** The hour's rollup; null for a bucket that took no sample. */
export function rollup(bucket: Bucket, prefixes: CgroupPrefixes): HostRollup | null {
	if (bucket.samples === 0) return null;
	const ms = (us: number) => us / 1000;
	let groups: HostRollup["cpu"]["groups"] = null;
	if (bucket.groups !== null) {
		groups = {};
		const names = new Set<string>([
			...BUILT_IN_GROUPS,
			...CONFIGURED_GROUPS.filter((group) => (prefixes[group]?.length ?? 0) > 0),
			...Object.keys(bucket.groups),
		]);
		for (const group of WORKLOAD_GROUPS) {
			if (!names.has(group)) continue;
			const totals = bucket.groups[group];
			const psi = totals?.psi ?? null;
			const usage: GroupUsage = {
				cpuMs: totals?.cpuMs ?? 0,
				memMeanBytes: bucket.cgroupSamples === 0 ? null : (totals?.memSum ?? 0) / bucket.cgroupSamples,
				memMaxBytes: totals?.memMax ?? 0,
				ioReadBytes: totals?.ioRead ?? null,
				ioWriteBytes: totals?.ioWrite ?? null,
				psiCpuSomeMs: psi && ms(psi.cpuSome),
				psiCpuFullMs: psi && ms(psi.cpuFull),
				psiMemSomeMs: psi && ms(psi.memSome),
				psiMemFullMs: psi && ms(psi.memFull),
				psiIoSomeMs: psi && ms(psi.ioSome),
				psiIoFullMs: psi && ms(psi.ioFull),
			};
			groups[group] = usage;
		}
	}
	const used = [...bucket.memUsed].sort((a, b) => a - b);
	const stalled = bucket.psi;
	const psi = stalled && eachPressure((key) => ms(stalled[key]));
	return {
		start: new Date(bucket.start).toISOString(),
		end: new Date(bucket.start + HOUR).toISOString(),
		samples: bucket.samples,
		cpu: {
			userMs: bucket.cpu.user,
			systemMs: bucket.cpu.system,
			iowaitMs: bucket.cpu.iowait,
			idleMs: bucket.cpu.idle,
			stealMs: bucket.cpu.steal,
			load1mMean: bucket.load && bucket.load.sum / bucket.load.count,
			load1mMax: bucket.load && bucket.load.max,
			groups,
		},
		memory: {
			usedMeanBytes: used.reduce((sum, n) => sum + n, 0) / used.length,
			usedP95Bytes: used[Math.max(0, Math.ceil(used.length * 0.95) - 1)]!,
			usedMaxBytes: used[used.length - 1]!,
			availMinBytes: bucket.memAvailMin,
			swapUsedMaxBytes: bucket.swapMax,
			majorFaults: bucket.majorFaults,
			oomKills: bucket.oomKills,
		},
		psi,
		disk: {
			freeMinBytes: bucket.diskFreeMin,
			totalBytes: bucket.diskTotal,
			readBytes: bucket.diskRead,
			writeBytes: bucket.diskWrite,
			ioTimeMs: bucket.diskIoTimeMs,
			caches: bucket.caches,
		},
		network: bucket.network,
		slots: bucket.slots,
	};
}

/** The bytes of the task cache's entries, from one listing of its single flat directory, or null when it is absent. */
export function questTasksBytes(env: NodeJS.ProcessEnv): number | null {
	const dir = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "tasks");
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		throw error;
	}
	let total = 0;
	for (const name of names) {
		try {
			const stat = lstatSync(join(dir, name));
			if (stat.isFile()) total += stat.size;
		} catch (error) {
			// Evicted since the listing.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return total;
}

/** The Nix store's total NAR size, read from its database read-only, or null where it is absent or unreadable. */
export async function nixStoreBytes(path = "/nix/var/nix/db/db.sqlite"): Promise<number | null> {
	if (!existsSync(path)) return null;
	try {
		const { Database } = await import("bun:sqlite");
		const db = new Database(path, { readonly: true });
		try {
			const row = db.query("SELECT SUM(narSize) AS bytes FROM ValidPaths").get() as {
				bytes: number | null;
			} | null;
			const bytes = row?.bytes;
			return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
		} finally {
			db.close();
		}
	} catch {
		// Busy, locked, or of a schema this does not know: the size is optional.
		return null;
	}
}

/** The host's hardware: on Linux from `/proc` and `/sys` under `root`. */
export function hostSpec(deps: HostMetricsDependencies): HostSpec {
	const space = diskSpace(deps.env);
	const base = {
		host: deps.host,
		os: deps.platform,
		arch: process.arch,
		logicalCores: availableParallelism(),
		diskTotalBytes: space?.total ?? null,
	};
	if (deps.platform !== "linux")
		return {
			...base,
			cpuModel: cpus()[0]?.model.trim() || null,
			physicalCores: null,
			memTotalBytes: totalmem(),
			isBattery: null,
		};
	const cpuinfo = readText(join(deps.root, "proc", "cpuinfo")) ?? "";
	const cores = new Set<string>();
	for (const block of cpuinfo.split(/\n\s*\n/)) {
		const physical = /^physical id\s*:\s*(\d+)/m.exec(block)?.[1];
		const core = /^core id\s*:\s*(\d+)/m.exec(block)?.[1];
		if (core !== undefined) cores.add(`${physical ?? 0}:${core}`);
	}
	const supplies = join(deps.root, "sys", "class", "power_supply");
	let isBattery = false;
	try {
		isBattery = readdirSync(supplies).some((name) => readText(join(supplies, name, "type"))?.trim() === "Battery");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const memTotal = fields(readText(join(deps.root, "proc", "meminfo"))).get("MemTotal");
	return {
		...base,
		cpuModel:
			/^model name\s*:\s*(.+)$/m.exec(cpuinfo)?.[1]?.trim().slice(0, 200) || cpus()[0]?.model.trim() || null,
		physicalCores: cores.size === 0 ? null : cores.size,
		memTotalBytes: memTotal === undefined ? totalmem() : memTotal * 1024,
		isBattery,
	};
}

/** Room left in an upload under construction, by entry kind. */
type Lists = Pick<HostMetricsUpload, "gateRuns" | "admitWaits" | "cacheSavings" | "cacheScrapes">;

/** Put `entry` into its list, or false when that list is full. */
function take(lists: Lists, entry: HostLogEntry): boolean {
	const [list, limit] =
		entry.kind === "gate"
			? [lists.gateRuns, HOST_METRICS_LIMITS.gateRuns]
			: entry.kind === "agent-admit"
				? [lists.admitWaits, HOST_METRICS_LIMITS.admitWaits]
				: entry.kind === "run"
					? [lists.cacheSavings, HOST_METRICS_LIMITS.cacheSavings]
					: [lists.cacheScrapes, HOST_METRICS_LIMITS.cacheScrapes];
	if (list.length >= limit) return false;
	(list as HostLogEntry[]).push(entry);
	return true;
}

/**
 * The entries of `dir`'s daily logs past `cursor`, into `lists`, and the cursor after the last one taken. Only whole
 * lines count, so a line still being written waits for the next drain; a line that is malformed or older than a
 * week is skipped. It stops at the first entry whose list is full, which the next drain takes first.
 */
export function drainLog(dir: string, cursor: Cursor | undefined, now: number, lists: Lists): Cursor | undefined {
	let at = cursor;
	for (const day of logDays(dir)) {
		if (at !== undefined && day < at.day) continue;
		let text: Buffer;
		try {
			text = readFileSync(join(dir, `${day}.jsonl`));
		} catch (error) {
			// Past the log's retention since the listing.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		let offset = at?.day === day && at.offset <= text.length ? at.offset : 0;
		for (let end = text.indexOf(10, offset); end !== -1; end = text.indexOf(10, offset)) {
			const line = text.subarray(offset, end).toString("utf8").trim();
			if (line !== "") {
				let entry: HostLogEntry | undefined;
				try {
					entry = parseHostLogEntry(JSON.parse(line), now);
				} catch {
					entry = undefined;
				}
				if (entry !== undefined && !take(lists, entry)) return { day, offset };
			}
			offset = end + 1;
		}
		at = { day, offset };
	}
	return at;
}

/** What `deps.fetch`'s answer did to the queue. */
type Posted = "sent" | "dropped" | "refused" | "retry";

function* bodies(upload: HostMetricsUpload): Generator<string> {
	const { path, limit } = INGEST["host-metrics"];
	const original = JSON.stringify(upload);
	if (Buffer.byteLength(original) <= limit) {
		yield original;
		return;
	}
	const empty = () => ({ ...upload, rollups: [], gateRuns: [], admitWaits: [], cacheSavings: [], cacheScrapes: [] });
	const overhead = Buffer.byteLength(JSON.stringify(empty()));
	const sections = ["rollups", "gateRuns", "admitWaits", "cacheSavings", "cacheScrapes"] as const;
	type Entry = HostMetricsUpload[(typeof sections)[number]][number];
	let batch: HostMetricsUpload = empty();
	let bytes = overhead;
	for (const section of sections)
		for (const entry of upload[section]) {
			const added = Buffer.byteLength(JSON.stringify(entry));
			if (overhead + added > limit) throw new Error(`a single host metrics entry is over ${path}'s body limit`);
			if (bytes + added + Number(batch[section].length > 0) > limit) {
				yield JSON.stringify(batch);
				batch = empty();
				bytes = overhead;
			}
			bytes += added + Number(batch[section].length > 0);
			const entries: Entry[] = batch[section];
			entries.push(entry);
		}
	if (bytes > overhead) yield JSON.stringify(batch);
}

async function post(
	deps: HostMetricsDependencies,
	target: { url: string; token: string },
	body: string,
	lines: string[],
): Promise<{ outcome: Posted; retryAfter?: number }> {
	const endpoint = target.url + INGEST["host-metrics"].path;
	let response: Response;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${target.token}`, "content-type": "application/json" },
			body,
			redirect: "error",
		});
	} catch (error) {
		lines.push(
			`${endpoint} is unreachable, so host metrics stay queued: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { outcome: "retry" };
	}
	if (response.ok) {
		await response.body?.cancel();
		return { outcome: "sent" };
	}
	if (response.status === 401) return { outcome: "refused" };
	if ([400, 403, 409, 413, 422].includes(response.status)) {
		lines.push(
			`${endpoint} refused host metrics (${response.status}), so the upload was dropped: ${(await response.text()).slice(0, 300)}`,
		);
		return { outcome: "dropped" };
	}
	// A 404 is an ingest server that does not serve host metrics yet; a 5xx or 429, one that cannot now.
	lines.push(`${endpoint} answered ${response.status}, so host metrics stay queued`);
	const after = Number(response.headers.get("retry-after"));
	return { outcome: "retry", retryAfter: Number.isFinite(after) && after > 0 ? after * 1000 : undefined };
}

/**
 * Post each queued upload, oldest first, after dropping its entries older than a week. A 401 drops the queue and
 * stops posting until the token changes; another refusal drops that upload; anything else backs off, doubling from
 * a minute to six hours or as `Retry-After` says.
 */
async function drainQueue(deps: HostMetricsDependencies, target: { url: string; token: string }): Promise<string[]> {
	const { env } = deps;
	const lines: string[] = [];
	const consent = hostMetricsConsent(env);
	if (consent === undefined) return lines;
	const queue = queuePath(env, target.url);
	if (!existsSync(queue)) return lines;
	const retry = readJson<{ next: number; backoff: number }>(retryPath(env, target.url));
	if (retry !== undefined && deps.now() < retry.next) return lines;
	const names = readdirSync(queue)
		.filter((name) => name.endsWith(".json"))
		.sort();
	for (const name of names) {
		const path = join(queue, name);
		let upload: HostMetricsUpload;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as HostMetricsUpload;
			upload = parseHostMetrics(freshHostMetrics(raw, deps.now()), deps.now());
		} catch (error) {
			rmSync(path, { force: true });
			lines.push(
				`dropped the queued host metrics ${name}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		if (emptyHostMetrics(upload)) {
			rmSync(path, { force: true });
			lines.push(`dropped the queued host metrics ${name}, older than a week`);
			continue;
		}
		let result: Awaited<ReturnType<typeof post>> = { outcome: "sent" };
		let dropped = false;
		for (const body of bodies(upload)) {
			let pending: ReturnType<typeof post> | undefined;
			await consent(() => {
				pending = post(deps, target, body, lines);
				void pending.catch(() => {});
			});
			if (!pending) return lines;
			result = await pending;
			if (result.outcome === "retry" || result.outcome === "refused") break;
			dropped ||= result.outcome === "dropped";
		}
		const { outcome, retryAfter } = result;
		const settled = outcome === "sent" || outcome === "dropped";
		await consent(() => {
			if (settled) {
				rmSync(path, { force: true });
				rmSync(retryPath(env, target.url), { force: true });
				if (!dropped) lines.push(`sent host metrics ${name} to ${target.url}/ingest/host-metrics`);
			} else if (outcome === "refused") {
				mkdirSync(join(metricsDirectory(env), "refused"), { recursive: true, mode: 0o700 });
				writeFileSync(refusedPath(env, target.url, target.token), "");
				rmSync(queue, { recursive: true, force: true });
				lines.push(
					`${target.url} refused this host's ingest token (401), so host metrics are dropped and sent no more until QUEST_INGEST_TOKEN changes`,
				);
			} else {
				const backoff = Math.min(MAX_BACKOFF, retry === undefined ? MIN_BACKOFF : retry.backoff * 2);
				writeAtomic(
					retryPath(env, target.url),
					JSON.stringify({ next: deps.now() + Math.max(backoff, retryAfter ?? 0), backoff }),
				);
			}
		});
		if (!settled) break;
	}
	return lines;
}

/**
 * One sample: with host metrics on and an ingest server named, read the host, add it to the current hour, and once
 * that hour has ended queue its rollup with the logs drained since; then post what is queued. With host metrics off
 * it does nothing but remove what an earlier pass queued. Returns what happened, a line each, for the sender's log.
 */
export async function hostMetricsPass(deps: HostMetricsDependencies): Promise<string[]> {
	const { env } = deps;
	const consent = hostMetricsConsent(env);
	if (consent === undefined) {
		// A config.json that cannot be read throws here instead of reading as an opt-out, which would drop the cursors
		// and resend every logged entry once fixed. Opting out through setup clears the logs with them.
		if (hostMetricsEnabled(env)) return [];
		rmSync(metricsDirectory(env), { recursive: true, force: true });
		return [];
	}
	const target = ingestTarget(env);
	if (target === null) {
		const marker = join(metricsDirectory(env), "untargeted");
		if (existsSync(marker)) return [];
		mkdirSync(metricsDirectory(env), { recursive: true, mode: 0o700 });
		writeFileSync(marker, "");
		return [
			`host metrics are on, but ${INGEST_URL} and ${INGEST_TOKEN} name no ingest server in the sender's environment, so the host is not sampled`,
		];
	}
	rmSync(join(metricsDirectory(env), "untargeted"), { force: true });
	if (existsSync(refusedPath(env, target.url, target.token))) return [];
	const now = deps.now();
	const lines: string[] = [];
	const state: SamplerState = readJson<SamplerState>(statePath(env)) ?? {
		prev: null,
		bucket: null,
		caches: null,
		cursors: {},
	};
	if (state.caches === null || now - state.caches.at >= CACHE_INTERVAL || now < state.caches.at)
		state.caches = { at: now, questTasksBytes: questTasksBytes(env), nixStoreBytes: await deps.nixStoreBytes() };
	const caches = { questTasksBytes: state.caches.questTasksBytes, nixStoreBytes: state.caches.nixStoreBytes };
	const sample = readSample(deps, now);
	const prefixes = cgroupPrefixes(env);
	let upload: HostMetricsUpload | undefined;
	if (state.bucket !== null && state.bucket.start > hourOf(now)) {
		lines.push(
			`the clock stepped back before ${new Date(state.bucket.start).toISOString()}, so that hour's samples were dropped`,
		);
		state.bucket = null;
		state.prev = null;
	}
	if (state.bucket !== null && state.bucket.start !== hourOf(now)) {
		const finished = rollup(state.bucket, prefixes);
		const lists: Lists = { gateRuns: [], admitWaits: [], cacheSavings: [], cacheScrapes: [] };
		state.cursors["host-runs"] = drainLog(logDirectory("host-runs", env), state.cursors["host-runs"], now, lists);
		state.cursors["cache-savings"] = drainLog(
			cacheSavingsDirectory(env),
			state.cursors["cache-savings"],
			now,
			lists,
		);
		upload = freshHostMetrics(
			{
				host: deps.host,
				at: new Date(now).toISOString(),
				spec: hostSpec(deps),
				rollups: finished === null ? [] : [finished],
				...lists,
			},
			now,
		);
		try {
			parseHostMetrics(upload, now);
		} catch (error) {
			// Only the rollup is built here; the drained entries were each checked as they were read.
			lines.push(
				`dropped the rollup of ${new Date(state.bucket.start).toISOString()}: ${error instanceof Error ? error.message : String(error)}`,
			);
			upload = { ...upload, rollups: [] };
			parseHostMetrics(upload, now);
		}
		state.bucket = null;
	}
	state.bucket ??= emptyBucket(hourOf(now), caches);
	state.bucket.caches = caches;
	accumulate(state.bucket, state.prev, sample);
	state.prev = sample;
	await consent(() => {
		mkdirSync(metricsDirectory(env), { recursive: true, mode: 0o700 });
		if (upload !== undefined && !emptyHostMetrics(upload)) {
			const queue = queuePath(env, target.url);
			mkdirSync(queue, { recursive: true, mode: 0o700 });
			writeAtomic(join(queue, `${now}.json`), JSON.stringify(upload));
		}
		writeAtomic(statePath(env), JSON.stringify(state));
	});
	return [...lines, ...(await drainQueue(deps, target))];
}

/** A reader of the admission ledgers' agents and gates on this host, resolving their directory once. */
export function ledgerSlots(): () => Slots {
	const gate = claimDirectory();
	const gates = fileHost(gate);
	const agents = fileHost(agentsDirectory(gate));
	return () => {
		const { running, queued } = gateSlots(gates);
		return { agents: pendingAgents(agents).length, gates: running, queued };
	};
}

/** Run `hostMetricsPass` every `SAMPLE_INTERVAL` until stopped; a failed pass is logged and the next one tries again. */
export async function runHostMetrics(deps: HostMetricsDependencies, log: (line: string) => void): Promise<never> {
	for (;;) {
		try {
			for (const line of await hostMetricsPass(deps)) log(line);
		} catch (error) {
			log(`host metrics: ${error instanceof Error ? error.message : String(error)}`);
		}
		await deps.sleep(SAMPLE_INTERVAL);
	}
}
