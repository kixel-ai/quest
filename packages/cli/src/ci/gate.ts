// Host-wide command admission, sized from the host itself: each command is charged the CPUs and working set its recent
// runs used, and waiting callers start in rank order while the running commands' CPU charges and theirs fit the host's
// CPU budget, once available memory shows room for their working sets. Proven short and light commands backfill what
// the head of the queue cannot use. The gate then owns the command's descendants until they stop, and holds nothing
// else while it runs.
import { CString, dlopen, FFIType, ptr, read } from "bun:ffi";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	createReadStream,
	type FSWatcher,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	watch,
	writeFileSync,
} from "node:fs";
import { availableParallelism, constants, cpus, hostname, tmpdir, totalmem, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
	argvName,
	type CommandMetrics,
	type GateLane,
	type GateWaited,
	unwrap,
	type WaitReason,
} from "@kixel-ai/quest-core";
import { envSessions, logWait } from "../pr/waits";
import {
	type Cancellation,
	cancelled,
	follow,
	forwards,
	GROUP,
	interrupts,
	received,
	requested,
	signalGroup,
} from "../sys/interrupt";
import { runs } from "../sys/program";
import {
	cgroupMetrics,
	ciSlice,
	measuredRun,
	questScope,
	startTime,
	subgroup,
	systemdScopes,
	userManagerGroup,
	weighCiSlice,
} from "../sys/supervise";
import { commandMetrics, gateSource, isoTime, logHostRun, unitMetrics } from "../telemetry/host-runs";
import { hostMetricsConsent, warnHostMetrics } from "../telemetry/telemetry-config";
import { DEFAULT_TIMEOUT, EXPIRED, gateLifetime } from "./gate-lifetime";
import {
	type Charge,
	charge,
	deadline,
	fileRuns,
	LIGHT_MS,
	light,
	quick,
	type Runs,
	type Usage,
	type Work,
} from "./gate-runs";
import { privateTmpfs, TMPFS_ENV, type Tmpfs } from "./gate-tmpfs";
import { stubbed } from "./job";

/** Which callers go first among those waiting in the queue: `finish` (open PR work) before `start` (everything else). */
export type Tier = "finish" | "start";

/**
 * One entry in a ledger: a unique id, when it was recorded, and the process ID of the gate or agent launcher that
 * holds it, with when that process started (see `processStart`), so a reused process ID holds nothing. `seen` is when
 * an entry whose process's start is unknown, as on Windows, was last refreshed (see `admit` and `hold`).
 */
export interface Entry {
	id: string;
	at: number;
	pid?: number;
	start?: string;
	seen?: number;
}

/**
 * One entry in the gate's ledger, with the charge its command holds against the CPU budget and available memory. One
 * with `queued` is a caller of that tier still waiting, as of `at`; one without is an admitted command, which holds its
 * charge until its gate releases it or ends. `light` marks a backfilled admission (see `admit`).
 */
export interface Admission extends Entry, Charge {
	queued?: Tier;
	light?: true;
	/** The cap of the command's private tmpfs, which `memory` includes (see gate-tmpfs.ts). */
	tmpfs?: number;
	/**
	 * The cgroup of the systemd scope that runs the command, which holds its tmpfs pages, as a path under the user's
	 * `background.slice`: the scope, or inside a CI stage the stage's slice and the scope (see `ciSlice`).
	 */
	group?: string;
}

/** A scope's group read from the ledger, which `tmpfsUsed` reads under the slice, must name a gate scope there. */
const SCOPE_GROUP = /^(?:background-questci[0-9a-f]+\.slice\/)?quest-gate-[\w-]+\.scope$/;

/** One version of a ledger. Versions only grow; 0 is the empty ledger. */
export interface Ledger<T extends Entry = Admission> {
	version: number;
	admissions: T[];
}

/** The machine-wide inputs to admission, replaceable in tests. */
export interface Host<T extends Entry = Admission> {
	/** Bytes available to a new command without swapping. */
	memory(): number;
	/**
	 * Whether an idle host still waits for one command's memory before its first start (see `admit`): false on macOS,
	 * which compresses and swaps rather than kill, so a busy Mac's low `vm_stat` reading would otherwise stall it.
	 */
	idleFloor: boolean;
	/**
	 * How much of the last 10 seconds some task stalled on memory, in percent: the higher of the host's and the user's
	 * `background.slice`'s Linux PSI `avg10`, and 0 where the kernel reports none (see `memoryPressure`).
	 */
	pressure(): number;
	/** Linux CPU stall percentages, or null where PSI is unavailable. */
	cpuPressure(): Pressure | null;
	/** The bytes of tmpfs held by the command whose scope's cgroup is `group` (see `Admission`); 0 where unknown. */
	tmpfsUsed(group: string): number;
	/** Wall-clock milliseconds, shared by every process on the host. */
	now(): number;
	/** Whether the process that recorded this entry still runs. */
	running(entry: Entry): boolean;
	/** The newest ledger. */
	ledger(): Ledger<T>;
	/**
	 * Atomically publish `admissions` as the version after `base`. False when another caller
	 * published since `base` was read, so the caller reads the ledger again and decides afresh.
	 */
	publish(base: Ledger<T>, admissions: T[]): boolean;
	/** Resolves after `ms`, or, given the `version` a waiting caller decided against, as soon as a newer one is published. */
	sleep(ms: number, signal: AbortSignal, version?: number): Promise<void>;
}

/**
 * What admission sizes from the host: the CPU budget the running and admitted commands' CPU charges share, and usable
 * memory, which sizes one command's memory (see `commandMemory`). Memory charges are not summed against it: a command's
 * peak lasts a moment, so peaks rarely coincide, and available memory guards what they do hold (see `admit`).
 */
export interface Limits {
	/** The CPUs gated commands may be charged together: CPU_BUDGET per logical CPU. */
	cpu: number;
	/** Usable memory (see `usableMemory`). */
	memory: number;
}

/** What held a command or agent admission. */
export type Waiting = WaitReason;

/** Milliseconds spent waiting on each reason. */
export type Waited = GateWaited;

/**
 * How often a waiting caller reads the ledger again when nothing publishes, which bounds how long freed memory, or room
 * a dead caller held, stays unused. A publish, such as a release, wakes callers waiting in the queue at once (see
 * `wake`); callers waiting for memory or CPU pressure still read every POLL_MS.
 */
export const POLL_MS = 250;

/**
 * How much later than its arrival a `start` caller ranks, so `finish` callers go first, while one that has waited this
 * long ranks with them in arrival order and still starts.
 */
export const STARVE_MS = 10 * 60_000;

/** How long an entry whose gate's start is unknown lasts without a refresh (see `admit` and `hold`). */
export const REFRESH_MS = 60_000;

/**
 * How long a new admission claims its command's memory on top of what available memory shows, which takes about
 * this long to reflect a starting command, so a burst cannot all start on one reading.
 */
export const RAMP_MS = 60_000;

/** The memory a gated build or test stack with no recorded runs is charged, and an agent is assumed to need. */
export const COMMAND_MEMORY = 4 * 2 ** 30;

/**
 * The CPUs a command with no recorded runs is charged. Gated commands keep about 1 CPU busy on average at the median
 * and 5 at p90, so an unknown one is charged well above the median until its own runs say otherwise.
 */
export const COLD_CPU = 4;

/**
 * The CPUs of charge each logical CPU budgets. A charge is a run's mean, and commands idle on I/O and between phases,
 * so twice the CPUs keeps the host busy, while the kernel shares the excess fairly within `background.slice`.
 */
export const CPU_BUDGET = 2;

/**
 * The Linux memory pressure (see `Host.pressure`) at which every admission but a priority one waits: the working
 * sets the gate charges are estimates, and stalls this long say the host is already short of memory.
 */
export const PRESSURE = 10;

/** How old a memory reading may be when a caller publishes the admission it decided; an older one is read again. */
const STALE_MS = 1000;

/** Usable memory: physical RAM, or a smaller cgroup/container limit. */
export function usableMemory(uid?: number): number {
	if (process.platform === "linux") return linuxMemory({ uid }).total;
	const constrained = process.constrainedMemory?.() ?? 0;
	return constrained > 0 ? Math.min(totalmem(), constrained) : totalmem();
}

/**
 * Derive the limits from the host: no configuration. CPU_BUDGET per host CPU, counting ones outside this process's
 * affinity, and all usable memory.
 */
export function hostLimits(
	processors = Math.max(availableParallelism(), cpus().length),
	memory = usableMemory(),
): Limits {
	return { cpu: CPU_BUDGET * processors, memory };
}

/** One command's memory on a host of `usable` memory: COMMAND_MEMORY, though never more than a quarter of it. */
export const commandMemory = (usable: number) => Math.min(COMMAND_MEMORY, usable / 4);

/** The charge of a command with no recorded runs: COLD_CPU within the CPU budget, and one command's memory. */
export function coldCharge(limits: Limits): Charge {
	return { cpu: Math.min(COLD_CPU, limits.cpu), memory: commandMemory(limits.memory) };
}

/** A memory.stat counter, or 0 where the file or key is absent. */
function cgroupStat(group: string, key: string): number {
	try {
		const stat = readFileSync(join(group, "memory.stat"), "utf8");
		return Number(stat.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1] ?? 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
}

/**
 * Clean file-backed page cache in cgroup `group`, reclaimable without swapping:
 * active and inactive file pages less dirty and writeback pages. Excludes
 * `shmem`/tmpfs, which Linux cgroup v2 omits from `active_file` and `inactive_file`.
 */
function reclaimableFileCache(group: string): number {
	try {
		const stat = readFileSync(join(group, "memory.stat"), "utf8");
		const read = (key: string) => Number(stat.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1] ?? 0);
		return Math.max(0, read("active_file") + read("inactive_file") - read("file_dirty") - read("file_writeback"));
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return 0;
		throw error;
	}
}

/** The user manager's slice that gate scopes run in (see `background`). */
const BACKGROUND_SLICE = "background.slice";

/** What `linuxMemory` reads: the roots, whose slice to count, and how to ask systemd for a missing slice's cap. */
interface LinuxMemoryOptions {
	proc?: string;
	cgroups?: string;
	uid?: number;
	/** The output of `systemctl --user show background.slice -p MemoryMax,MemoryHigh` for `uid`'s user manager. */
	show?: (uid: number) => string;
}

/**
 * Asks the caller's own user manager, the only one a gated command's `uid` (see `sliceUser`) names, for the slice's
 * caps. They are the unit's configuration, not its state, so a process asks once however often its admission polls.
 */
function showSlice(uid: number): string {
	if (uid !== process.getuid?.()) throw new Error(`gate can only ask systemd for its own user's ${BACKGROUND_SLICE}`);
	if (shownSlice !== undefined) return shownSlice;
	const show = spawnSync("systemctl", ["--user", "show", BACKGROUND_SLICE, "-p", "MemoryMax,MemoryHigh"], {
		encoding: "utf8",
	});
	if (show.error || show.status !== 0)
		throw new Error(`gate cannot read ${BACKGROUND_SLICE}'s memory cap: ${show.error?.message ?? show.stderr.trim()}`);
	shownSlice = show.stdout;
	return shownSlice;
}

let shownSlice: string | undefined;

/** The smaller of `systemctl show`'s `MemoryMax` and `MemoryHigh` in bytes, or Infinity when both are unset. */
function sliceCap(shown: string): number {
	const caps = ["MemoryMax", "MemoryHigh"].map((key) => {
		const value = shown.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1]?.trim();
		if (value === "infinity") return Infinity;
		if (value === undefined || !/^\d+$/.test(value))
			throw new Error(`gate cannot read ${BACKGROUND_SLICE}'s ${key} from systemd: ${value ?? "missing"}`);
		return Number(value);
	});
	return Math.min(...caps);
}

/**
 * Bound host RAM and available memory by the command's cgroup and its ancestors. With `uid`,
 * the command gets a new scope in that user's `background.slice`, so the caller's own scope
 * limits neither the command's budget nor the headroom shared with other gated commands.
 */
export function linuxMemory({
	proc = "/proc",
	cgroups = "/sys/fs/cgroup",
	uid,
	show = showSlice,
}: LinuxMemoryOptions = {}): { total: number; available: number } {
	const meminfo = readFileSync(join(proc, "meminfo"), "utf8");
	const bytes = (key: string) => {
		const value = meminfo.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m"))?.[1];
		if (value === undefined) throw new Error(`gate cannot read Linux ${key}`);
		return Number(value) * 1024;
	};
	let total = bytes("MemTotal");
	let available = bytes("MemAvailable");
	/**
	 * Bound `total` and the headroom by the limits of the cgroup at `path` under `root` and of each ancestor.
	 * Returns whether it read the cgroup's own limits, which a missing cgroup has none of.
	 */
	const bound = (root: string, path: string): boolean => {
		// Child cgroups inherit their parents' limits and shared memory usage. The
		// walk ends at the mount point, which a container without a cgroup
		// namespace bind-mounts from its own cgroup: its membership path may not
		// exist below the mount, but the container's limit still applies there.
		const start = resolve(root, `.${path}`);
		// A cgroup namespace shows a cgroup outside it as `/..`, which is not mounted.
		const inside = relative(root, start);
		if (inside === ".." || inside.startsWith(`..${sep}`)) return false;
		let own = false;
		for (let group = start; ; group = dirname(group)) {
			for (const file of ["memory.max", "memory.high"]) {
				try {
					const limit = Number(readFileSync(join(group, file), "utf8").trim());
					if (!Number.isFinite(limit) || limit <= 0) {
						own ||= group === start; // "max"
						continue;
					}
					const current = Number(readFileSync(join(group, "memory.current"), "utf8").trim());
					if (!Number.isFinite(current) || current < 0) throw new Error("gate cannot read Linux cgroup memory usage");
					// Usage includes clean file-backed page cache (active and inactive),
					// which the kernel reclaims without swapping; subtract it (less dirty/
					// writeback pages, and leaving shmem/tmpfs charged) so cold or active
					// build reads do not falsely block admission while PSI guards thrashing.
					const used = Math.max(0, current - reclaimableFileCache(group));
					total = Math.min(total, limit);
					available = Math.min(available, Math.max(0, limit - used));
					own ||= group === start;
				} catch (error) {
					// The memory controller may not be enabled in every ancestor.
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			if (group === root || group === dirname(group)) break;
		}
		return own;
	};
	if (uid === undefined) {
		const path = /^0::(.*)$/m.exec(readFileSync(join(proc, "self/cgroup"), "utf8"))?.[1];
		if (path === undefined) throw new Error("gate needs the unified cgroup hierarchy (cgroup v2)");
		bound(resolve(cgroups), path);
	} else if (!bound(resolve(cgroups), slicePath(uid))) {
		// Before the first scope starts, or after the last exits, the slice may have no cgroup.
		// The walk still counts its ancestors. The empty slice has its full configured cap free.
		const cap = sliceCap(show(uid));
		total = Math.min(total, cap);
		available = Math.min(available, cap);
	}
	return { total, available };
}

/** The cgroup of user `uid`'s `background.slice`, below the cgroup v2 root. */
const slicePath = (uid: number) => `${userManagerGroup(uid)}/${BACKGROUND_SLICE}`;

type Pressure = { avg10: number; avg60: number };
type PressureOptions = Pick<LinuxMemoryOptions, "proc" | "cgroups" | "uid">;

/** Maximize each Linux PSI window independently across the host and the optional background slice. */
function pressure(
	resource: "cpu" | "memory",
	{ proc = "/proc", cgroups = "/sys/fs/cgroup", uid }: PressureOptions,
): Pressure | null {
	const files = [join(proc, "pressure", resource)];
	if (uid !== undefined) files.push(join(cgroups, `.${slicePath(uid)}`, `${resource}.pressure`));
	let most: Pressure | null = null;
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			// ENOENT: no PSI, or no slice yet. EOPNOTSUPP: PSI built in but disabled at boot (`psi=0`).
			if (["ENOENT", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
			throw error;
		}
		const match = /^some avg10=(\d+(?:\.\d+)?) avg60=(\d+(?:\.\d+)?)(?: |$)/m.exec(text);
		if (!match || Number(match[1]) > 100 || Number(match[2]) > 100)
			throw new Error(`gate cannot read ${resource} pressure from ${file}`);
		most ??= { avg10: 0, avg60: 0 };
		most.avg10 = Math.max(most.avg10, Number(match[1]));
		most.avg60 = Math.max(most.avg60, Number(match[2]));
	}
	return most;
}

/** Linux memory stalls over ten seconds, or zero where PSI is unavailable. */
export function memoryPressure(options: PressureOptions = {}): number {
	return pressure("memory", options)?.avg10 ?? 0;
}

/** Linux CPU stalls, distinct from a measured zero on an idle host. */
export function cpuPressure(options: PressureOptions = {}): Pressure | null {
	return pressure("cpu", options);
}

/** Below the 16.5% sustained stalls seen with external work. Require both windows to ignore bursts and recover quickly. */
const CPU_PRESSURE = 15;

/** Whether CPU stalls are both sustained and current. */
export function cpuStarved(reading: Pressure | null): boolean {
	return reading !== null && reading.avg10 >= CPU_PRESSURE && reading.avg60 >= CPU_PRESSURE;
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
export function readDarwinMemory(): number {
	const vmStat = spawnSync("/usr/bin/vm_stat", { encoding: "utf8", env: { LC_ALL: "C" } });
	if (vmStat.error || vmStat.status !== 0)
		throw new Error(`gate cannot run vm_stat: ${vmStat.error?.message ?? vmStat.stderr.trim()}`);
	return darwinMemory(vmStat.stdout, totalmem());
}

/**
 * The account's home directory from the user database, not `$HOME`, which
 * callers may override; null for an account missing from it. Bun's `userInfo()`
 * prefers `$HOME`, so this asks libc's `getpwuid_r`, which also reaches macOS
 * Directory Services and Linux NSS accounts, as `userInfo()` without `$HOME` does.
 */
export function accountHome(): string | null {
	if (process.platform === "win32") return userInfo().homedir;
	const offset = PW_DIR[process.platform as keyof typeof PW_DIR];
	return offset === undefined ? spawnedHome() : passwdHome(process.getuid!(), offset);
}

/** Where `struct passwd` keeps `pw_dir` on 64-bit hosts: macOS adds `pw_change` and `pw_class` before it. */
const PW_DIR = { darwin: 48, linux: 32 } as const;
/** The libc each platform loads: an absolute macOS path, since dyld may resolve a bare leaf name from the cwd, which can be an untrusted worktree. */
export const LIBC = { darwin: "/usr/lib/libSystem.B.dylib", linux: "libc.so.6" } as const;
const ENOENT = 2;
const ERANGE = 34;

function passwdHome(uid: number, offset: number): string | null {
	const libc = dlopen(LIBC[process.platform as keyof typeof LIBC], {
		getpwuid_r: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
	});
	try {
		// Larger than either platform's `struct passwd`.
		const entry = new Uint8Array(128);
		const found = new BigUint64Array(1);
		for (let size = 4096; ; size *= 2) {
			const strings = new Uint8Array(size);
			const code = libc.symbols.getpwuid_r(uid, ptr(entry), ptr(strings), size, ptr(found));
			if (code === ERANGE && size < 1 << 20) continue;
			// libuv, behind Bun's `userInfo()`, reads a missing entry as ENOENT, as some NSS modules report it.
			if ((code === 0 && found[0] === 0n) || code === ENOENT) return null;
			if (code !== 0) throw new Error(`gate cannot look up the account's home: getpwuid_r failed with errno ${code}`);
			return passwdDir(entry, offset);
		}
	} finally {
		libc.close();
	}
}

/** The `pw_dir` of a filled `struct passwd`; null when empty, since an empty home would make the ledger path cwd-relative. */
export function passwdDir(entry: Uint8Array, offset: number): string | null {
	return new CString(read.ptr(ptr(entry), offset)).toString() || null;
}

/** The account's home as `userInfo()` reads it in a child without `$HOME`, where libc's layout is unknown. */
export function spawnedHome(): string | null {
	const script = `try {
		process.stdout.write(require("node:os").userInfo().homedir);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}`;
	// A compiled Quest runs the script as Bun would. The root holds no project config.
	const lookup = spawnSync(process.execPath, ["-e", script], {
		cwd: "/",
		env: { BUN_BE_BUN: "1" },
		encoding: "utf8",
	});
	if (lookup.error) throw lookup.error;
	if (lookup.status !== 0) throw new Error(`gate cannot look up the account's home: ${lookup.stderr.trim()}`);
	return lookup.stdout || null;
}

/**
 * The Linux PID namespace this process runs in, such as a sandbox's own, or undefined elsewhere.
 * A gate only sees the process IDs of its namespace, so it cannot tell whether a gate in another
 * one still runs, and would drop that gate's entries at once.
 */
export function pidNamespace(): string | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		return /^pid:\[(\d+)\]$/.exec(readlinkSync("/proc/self/ns/pid"))?.[1];
	} catch {
		return undefined;
	}
}

/**
 * The format version of the gate and agents ledgers, part of their paths, so builds whose ledgers disagree never share one.
 * Bump it with any change to what an admission records or how a gate keeps one that an older gate
 * would misread. An added optional field needs none: older gates keep every field of the entries
 * they carry forward, and only miss what it adds, as a gate without it would.
 */
export const LEDGER_VERSION = 4;

/**
 * Every caller of one user on one host and PID namespace shares this directory, whatever its
 * environment or login sessions. It is named for the host, since a home directory may be shared
 * between machines, and for the namespace, since a gate judges another's admission by its
 * process ID (see `pidNamespace`). An account missing from the user database, as in arbitrary-UID
 * containers, has no home of its own, so it shares one in `tmp` keyed by its UID.
 */
export function claimDirectory(
	home = accountHome(),
	host = hostname(),
	uid = process.getuid?.(),
	tmp = "/tmp",
	namespace: string | null = pidNamespace() ?? null,
): string {
	const name = namespace === null ? host : `${host}-pid${namespace}`;
	const ledger = `admissions-v${LEDGER_VERSION}`;
	if (home !== null) return join(home, ".cache", "quest", ledger, name);
	// Other users can create this name first, so it must be a directory only this UID can write.
	const root = join(tmp, `quest-${uid}`);
	try {
		mkdirSync(root, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = lstatSync(root);
	if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0)
		throw new Error(`gate cannot trust ${root}: it must be a directory that only UID ${uid} can write`);
	return join(root, ledger, name);
}

/** Whether `value` is a ledger entry. */
function isEntry(value: unknown): value is Entry {
	const entry = value as Partial<Entry> | null;
	return (
		typeof entry?.id === "string" &&
		Number.isFinite(entry.at) &&
		(entry.pid === undefined || (Number.isSafeInteger(entry.pid) && entry.pid > 0)) &&
		(entry.start === undefined || typeof entry.start === "string") &&
		(entry.seen === undefined || Number.isFinite(entry.seen))
	);
}

/** Whether `value` is an entry of the gate's ledger. */
function isAdmission(value: unknown): value is Admission {
	const entry = value as Partial<Admission>;
	const amount = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
	return (
		isEntry(value) &&
		amount(entry.cpu) &&
		amount(entry.memory) &&
		(entry.queued === undefined || entry.queued === "finish" || entry.queued === "start") &&
		(entry.light === undefined || (entry.light === true && entry.queued === undefined)) &&
		(entry.tmpfs === undefined || (amount(entry.tmpfs) && entry.tmpfs <= entry.memory!)) &&
		(entry.group === undefined || (typeof entry.group === "string" && SCOPE_GROUP.test(entry.group)))
	);
}

/** A version cut short, as by power loss, is read as empty: its commands ended with the host. */
function parse<T extends Entry>(text: string, valid: (value: unknown) => value is T): T[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return [];
	}
	return Array.isArray(value) && value.every(valid) ? value : [];
}

/** Whether a process with this ID exists on the host. A reused ID reads as alive, which only holds its entry longer. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: it exists, but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * When a process started, so that a reused process ID never passes for the one recorded: on Linux
 * the boot's ID and the start time in clock ticks since boot, on macOS the start date `ps` reports
 * in UTC, whatever the caller's time zone and locale. Undefined once the process is gone, and on
 * Windows, which offers neither cheaply.
 */
export function processStart(pid: number): string | undefined {
	if (process.platform === "linux") {
		try {
			return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${startTime(pid)}`;
		} catch (error) {
			if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
			throw error;
		}
	}
	if (process.platform !== "darwin") return undefined;
	const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
		encoding: "utf8",
		env: { TZ: "UTC", LC_ALL: "C" },
	});
	return (ps.status === 0 && ps.stdout.trim()) || undefined;
}

/**
 * Remove a file that another caller may already have removed, or on Windows may still hold open
 * or be removing too. Bun on Windows reports a concurrent removal as EFAULT, where Node reports EPERM.
 */
function remove(file: string) {
	try {
		rmSync(file, { force: true });
	} catch (error) {
		if (!["EPERM", "EBUSY", "EFAULT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
}

/**
 * How long a draft version left by a caller that died before publishing stays in the ledger's directory, and how long
 * a published version may sit pruned below the newest before a stalled caller's late copy of it is no longer trusted.
 */
const DRAFT_MS = 60_000;

/**
 * The ledger is a directory of numbered versions, each the JSON list of entries. A caller publishes version N + 1 by
 * linking a complete draft to that name, which only one caller can create. No lock is held, so a caller that dies at
 * any point leaves nothing that blocks the others. A `uid` says the commands run in that user's `background.slice`,
 * whose headroom bounds the host's memory (see `linuxMemory`) and whose pressure counts (see `memoryPressure`).
 */
export function fileHost(directory: string, now = Date.now, uid?: number): Host {
	return ledgerHost(directory, now, uid, isAdmission);
}

/** A ledger of plain entries in `directory`, as `quest gate admit` keeps beside the gate's (see `fileHost`). */
export function entryHost(directory: string, now = Date.now): Host<Entry> {
	return ledgerHost(directory, now, undefined, isEntry);
}

function ledgerHost<T extends Entry>(
	directory: string,
	now: () => number,
	uid: number | undefined,
	valid: (value: unknown) => value is T,
): Host<T> {
	const path = (version: number) => join(directory, String(version));
	const latest = (): number => {
		let names: string[];
		try {
			names = readdirSync(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		return names.reduce((max, name) => (/^\d+$/.test(name) ? Math.max(max, Number(name)) : max), 0);
	};
	// Each waiting caller checks every entry's gate per poll, and macOS reads a start only by running `ps`, so there a
	// process ID whose start matched once is only checked for being alive after that, while the ledger still names it.
	// Its process IDs climb to 99,999 before any is reused, so none is reused between two polls. Linux reads a start
	// from a file, cheaply enough to check it every time.
	const started = new Map<number, string>();
	const ledger = (): Ledger<T> => {
		for (;;) {
			const version = latest();
			if (version === 0) return { version, admissions: [] };
			let admissions: T[];
			try {
				admissions = parse(readFileSync(path(version), "utf8"), valid);
			} catch (error) {
				// Superseded and pruned since the listing: gone, or on Windows refusing reads while it is removed.
				if (latest() === version) throw error;
				continue;
			}
			const named = new Set(admissions.map(({ pid }) => pid));
			for (const pid of started.keys()) if (!named.has(pid)) started.delete(pid);
			return { version, admissions };
		}
	};
	return {
		memory: () =>
			process.platform === "darwin"
				? readDarwinMemory()
				: process.platform === "linux"
					? linuxMemory({ uid }).available
					: process.availableMemory(),
		idleFloor: process.platform !== "darwin",
		cpuPressure: () => (process.platform === "linux" ? cpuPressure({ uid }) : null),
		pressure: () => (process.platform === "linux" ? memoryPressure({ uid }) : 0),
		tmpfsUsed: (group) => (uid === undefined ? 0 : cgroupStat(join("/sys/fs/cgroup", slicePath(uid), group), "shmem")),
		now,
		running(entry) {
			const { pid, start } = entry;
			if (pid === undefined) return false;
			if (!alive(pid)) {
				started.delete(pid);
				return false;
			}
			if (start === undefined || started.get(pid) === start) return true;
			if (processStart(pid) !== start) return false;
			if (process.platform === "darwin") started.set(pid, start);
			return true;
		},
		ledger,
		publish(base, admissions) {
			mkdirSync(directory, { recursive: true });
			const version = base.version + 1;
			const draft = join(directory, `${randomUUID()}.tmp`);
			writeFileSync(draft, JSON.stringify(admissions));
			try {
				linkSync(draft, path(version));
			} catch (error) {
				// EEXIST: another caller published first. ENOENT: a prune took the draft after a clock step.
				if (["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
				throw error;
			} finally {
				remove(draft);
			}
			// A caller that stalled after reading can recreate a version already pruned below the
			// newest. That copy is outside the ledger's history, so it admitted no one.
			const newest = ledger();
			const added = admissions.filter((admission) => !base.admissions.some(({ id }) => id === admission.id));
			const kept =
				newest.version === version ||
				(added.length > 0 && added.every((admission) => newest.admissions.some(({ id }) => id === admission.id)));
			if (!kept) {
				remove(path(version));
				return false;
			}
			// Older versions, and drafts left by callers that died before publishing.
			for (const name of readdirSync(directory)) {
				const file = join(directory, name);
				try {
					if (/^\d+$/.test(name) ? Number(name) < newest.version : statSync(file).mtimeMs < now() - DRAFT_MS)
						remove(file);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			return true;
		},
		sleep: (ms, signal, version) =>
			version === undefined ? sleep(ms, undefined, { signal }) : wake(directory, latest, version, ms, signal),
	};
}

/**
 * Resolve after `ms`, or once `latest()` passes `version`. Watches the ledger's directory, registered before reading
 * `latest()` so a publish during setup still wakes. An event only prompts the caller to decide again on the ledger;
 * it never admits. Where the directory cannot be watched, as before any publish created it or past the host's watch
 * limits, the timeout alone wakes, as a plain poll.
 */
function wake(
	directory: string,
	latest: () => number,
	version: number,
	ms: number,
	signal: AbortSignal,
): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		let watcher: FSWatcher | undefined;
		const done = (error?: unknown) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			watcher?.close();
			watcher = undefined;
			if (error === undefined) resolve();
			else reject(error);
		};
		const abort = () => done(signal.reason);
		const check = () => {
			try {
				if (latest() !== version) done();
			} catch {
				// The caller's next ledger read reports it.
				done();
			}
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", abort, { once: true });
		try {
			// A publish writes a draft, links it as the new version, removes the draft, and prunes older versions:
			// only the link can move `latest()`, so draft events are skipped.
			watcher = watch(directory, { persistent: false }, (_, name) => {
				if (!name?.endsWith(".tmp")) check();
			});
			watcher.on("error", () => {
				watcher?.close();
				watcher = undefined;
			});
		} catch {
			watcher = undefined;
		}
		check();
	});
}

/**
 * The entries of `ledger` that still hold their place at `now`: each whose gate still runs, and for one whose gate's
 * start is unknown, only while refreshed within REFRESH_MS, since a reused process ID could pass for it.
 */
function live(host: Host, ledger: Ledger, now: number): Admission[] {
	return ledger.admissions.filter(
		(entry) => host.running(entry) && (entry.start !== undefined || (entry.seen ?? entry.at) > now - REFRESH_MS),
	);
}

/** When a queued caller ranks: `start` callers STARVE_MS after their arrival, so `finish` callers go first. */
const rank = (entry: Admission) => entry.at + (entry.queued === "start" ? STARVE_MS : 0);

/** The queued callers among `entries`, first to start first: by rank, then by their order in the ledger. */
function queue(entries: Admission[]): Admission[] {
	return entries.filter((entry) => entry.queued !== undefined).sort((a, b) => rank(a) - rank(b));
}

/** Remove entry `id` from the ledger, if it is still there. */
export function release(host: Host, id: string): void {
	for (let ledger = host.ledger(); ledger.admissions.some((entry) => entry.id === id); ledger = host.ledger())
		if (
			host.publish(
				ledger,
				ledger.admissions.filter((entry) => entry.id !== id),
			)
		)
			return;
}

/**
 * Until `signal` aborts, keep `admission`, of a gate whose start is unknown, as on Windows, from expiring (see `live`):
 * refresh its `seen` every REFRESH_MS / 2, and put it back if another caller dropped it as stale, as after the host
 * slept, since its command still runs.
 */
export async function hold(host: Host, admission: Admission, signal: AbortSignal): Promise<void> {
	for (;;) {
		try {
			await host.sleep(REFRESH_MS / 2, signal);
		} catch (error) {
			if (signal.aborted) return;
			throw error;
		}
		// Released while the sleep resolved: putting the admission back would hold room until the gate exits.
		if (signal.aborted) return;
		for (let ledger = host.ledger(); ; ledger = host.ledger()) {
			const now = host.now();
			const kept = ledger.admissions.some((entry) => entry.id === admission.id);
			const refreshed = kept
				? ledger.admissions.map((entry) => (entry.id === admission.id ? { ...entry, seen: now } : entry))
				: [...ledger.admissions, { ...admission, seen: now }];
			if (host.publish(ledger, refreshed)) break;
		}
	}
}

/**
 * How a caller is admitted: `queue` waits its turn in rank order; `quick`, a likely short and light command (see
 * gate-runs.ts), does too but skips CPU pressure; `light`, a proven one, may also backfill room the head of the queue
 * cannot use; `priority`, a check that lands PRs, skips the queue and the CPU budget.
 */
export type Lane = GateLane;

/** What holds a waiting caller, and where it stands. */
export interface Wait {
	reason: Waiting;
	/** Callers ranked ahead of it in the queue; none for a priority caller, which takes no place. */
	ahead: number;
	/** Callers waiting in the queue, it included where it holds a place. */
	queued: number;
	/** Admitted commands still running. */
	running: number;
}

/** How `admit` waits for one caller. */
export interface AdmitOptions {
	/** Accumulates wait intervals even when admission is interrupted. */
	waited?: Waited;
	/** Told each time the caller waits, with what holds it. */
	waiting?: (wait: Wait) => void;
	/** How the caller is admitted; `queue` when omitted. */
	lane?: Lane;
	/** Which callers a queued one waits behind (see `rank`); `start` when omitted. */
	tier?: Tier;
	/** What the command is charged; `coldCharge(limits)` when omitted. */
	charge?: Charge;
	/** The cap of the command's private tmpfs, added to its memory charge. */
	tmpfs?: number;
	/** The cgroup of the scope the command will run in, through which others read how much of its tmpfs it fills. */
	group?: string;
}

/** The sum of `charges`' `key`. */
const sum = (charges: Charge[], key: keyof Charge) => charges.reduce((total, charge) => total + charge[key], 0);

/** Whether `charges` fit the CPU budget together. */
const fits = (limits: Limits, charges: Charge[]) => sum(charges, "cpu") <= limits.cpu;

/** A charge held against the CPU budget, marked when a light command backfilled it. */
export type Held = Charge & Pick<Admission, "light">;

/**
 * Whether the CPU budget has room for a caller of `lane` charged `charge` beside the `admitted` commands, with `ahead`
 * the callers queued ahead of it in rank order (see `admit`).
 */
export function room(limits: Limits, lane: Lane, charge: Charge, admitted: Held[], ahead: Held[]): boolean {
	if (lane === "priority") return true;
	const heavy = admitted.filter((entry) => !entry.light);
	if ((ahead.length === 0 && heavy.length === 0) || fits(limits, [...admitted, ...ahead, charge])) return true;
	if (lane !== "light") return false;
	// A light caller also backfills what the head of the queue could not use even once the light commands running end.
	const first = ahead[0];
	return (
		first !== undefined && heavy.length > 0 && !fits(limits, [...heavy, first]) && fits(limits, [...admitted, charge])
	);
}

/** How many CPU budgets of queued charges the gate may hold before agent admission pauses (see `gateSnapshot`). */
const BACKLOG = 2;

/** Live CPU charges and the backlog that pauses agent admission, from one ledger read. */
export function gateSnapshot(limits: Limits, host: Host) {
	const present = live(host, host.ledger(), host.now());
	const queued = queue(present);
	const running = present.filter((entry) => entry.queued === undefined);
	const head = queued[0];
	const queuedCpu = sum(queued, "cpu");
	// A head that fits could be waiting for memory or pressure, so it never counts as CPU backlog.
	const backlog = head !== undefined && queuedCpu > BACKLOG * limits.cpu && !room(limits, "queue", head, running, []);
	return {
		budget: limits.cpu,
		pressure: host.cpuPressure(),
		running: running.length,
		runningCpu: sum(running, "cpu"),
		queued: queued.length,
		queuedCpu,
		backlog,
	};
}

/**
 * Wait until the host has room for a command charged `charge`, then record its admission, which holds that charge
 * until `release` or until its gate ends; a release frees it for the next caller at once, a gate's end within POLL_MS.
 *
 * Every caller but a priority one records its place, with its charge, when it starts waiting. They start in rank
 * order: every `finish` caller before any `start` caller, except that a `start` caller ranks STARVE_MS after its
 * arrival, so it never waits behind finish work that arrived more than that after it. A caller starts once the CPU
 * charges of every admitted command, every caller ranked ahead, and its own fit the CPU budget; the head of the queue
 * starts with no other command running but light ones, however large its charge, so none waits forever.
 *
 * A `light` caller may also start ahead of its turn once its charge fits the CPU budget beside every admitted
 * command's, and the head of the queue could not start even once the light commands running end, so backfill delays
 * the head by at most the LIGHT_MS a light command runs. A `priority` caller takes no place and skips the CPU budget.
 * Every admission counts against the CPU budget for everyone else.
 *
 * Every caller then waits for available memory of its own memory charge, and a queued or quick one also for those of
 * callers ranked ahead, on top of the charge of each command admitted in the last RAMP_MS, whose memory may not show yet,
 * so a burst cannot all start on one reading. A light command, at most LIGHT_MEMORY for under LIGHT_MS, counts for only
 * LIGHT_MS, and a light caller needs only its own memory, so it never waits behind a head waiting for memory and holds
 * back a head waiting for memory at most LIGHT_MS. The head of the queue with nothing heavy running, and a priority
 * caller, need at most one command's memory; with nothing gated running at all, that head needs none where
 * `host.idleFloor` is false. Every other caller also waits on memory pressure, and a queued one on sustained CPU
 * stalls: holding a quick or light command, of at most LIGHT_CPU for under LIGHT_MS, costs it more than it frees.
 *
 * A place lasts until its caller is admitted, cancelled, or its gate ends; one whose gate's start time is unknown, as
 * on Windows, could pass for a reused process ID, so its caller refreshes it, and it frees REFRESH_MS after the last
 * refresh. Such a gate's admission is refreshed the same way while its command runs (see `hold`).
 *
 * Each caller decides against the newest ledger and publishes atomically, so concurrent callers never overcommit the
 * CPU budget. There is no admission timeout. Resolves with the admission, what it waited on, and whether the admission
 * recorded no start, so it expires unless `hold` refreshes it.
 */
export async function admit(
	limits: Limits,
	host: Host,
	signal: AbortSignal,
	{
		waiting,
		waited = { load: 0, queue: 0, memory: 0 },
		lane = "queue",
		tier = "start",
		charge = coldCharge(limits),
		tmpfs,
		group,
	}: AdmitOptions = {},
): Promise<{ id: string; admission: Admission; waited: Waited; expires: boolean }> {
	// An idle head still needs one command's memory beside its uncut cap, so a larger cap could never start.
	if (tmpfs !== undefined && tmpfs + commandMemory(limits.memory) > limits.memory)
		throw new Error(
			`--tmpfs ${tmpfs} bytes leaves less than one command's ${commandMemory(limits.memory)} bytes of the ${limits.memory} bytes of usable memory`,
		);
	const id = randomUUID();
	let admission: Admission | undefined;
	// Keep the last reason through retries, including a lost publish after the final sleep.
	let interval: { reason: Waiting; start: number } | undefined;
	const transition = (reason?: Waiting) => {
		if (interval?.reason === reason) return;
		const now = Math.round(host.now());
		if (interval) waited[interval.reason] += Math.max(0, now - interval.start);
		interval = reason === undefined ? undefined : { reason, start: now };
	};
	const self = {
		pid: process.pid,
		start: processStart(process.pid),
		cpu: charge.cpu,
		memory: charge.memory + (tmpfs ?? 0),
		...(tmpfs !== undefined && { tmpfs, ...(group !== undefined && { group }) }),
	};

	/** One decision against the newest ledger: true once admitted. */
	const turn = async (): Promise<boolean> => {
		const ledger = host.ledger();
		// Read after the ledger, so only a backward clock step dates an entry in the future.
		const now = host.now();
		if (ledger.admissions.some((entry) => entry.at > now || (entry.seen ?? 0) > now)) {
			// Date those now, keeping their order, so every caller already queued still ranks ahead of later arrivals,
			// and each still expires. A forward step can only expire places and ramps early.
			host.publish(
				ledger,
				ledger.admissions.map((entry) => ({
					...entry,
					at: Math.min(entry.at, now),
					...(entry.seen !== undefined && { seen: Math.min(entry.seen, now) }),
				})),
			);
			return false;
		}
		const present = live(host, ledger, now);
		const mine = present.find((entry) => entry.id === id);
		// Admitted already, as when its publish read back a newer version another caller had built on it.
		if (mine !== undefined && mine.queued === undefined) {
			admission = mine;
			return true;
		}
		const others = present.filter((entry) => entry !== mine);
		const refresh = mine !== undefined && mine.start === undefined && (mine.seen ?? mine.at) <= now - REFRESH_MS / 2;
		if (lane !== "priority" && (mine === undefined || refresh)) {
			// Take a place at the back, or refresh one that would otherwise expire where it stands.
			const place: Admission = mine ? { ...mine, seen: now } : { id, at: now, ...self, queued: tier };
			host.publish(ledger, mine ? present.map((entry) => (entry === mine ? place : entry)) : [...present, place]);
			return false;
		}
		const admitted = others.filter((entry) => entry.queued === undefined);
		// Ranked in the ledger's own order, so every caller breaks ties alike.
		const queued = queue(present);
		const ahead = mine === undefined ? [] : queued.slice(0, queued.indexOf(mine));
		// The head of the queue with nothing heavy running always has room, and needs at most one command's memory.
		const head = lane !== "priority" && ahead.length === 0 && admitted.every((entry) => entry.light);
		let reason: Waiting | null = room(limits, lane, charge, admitted, ahead) ? null : "queue";
		let read = now;
		if (reason === null && (host.idleFloor || !head || admitted.length > 0)) {
			const reserve = sum(lane === "light" ? [self] : [...ahead, self], "memory");
			// A light command ends within LIGHT_MS, so its memory may not show for only that long.
			const ramping = (entry: Admission) => entry.at > now - (entry.light ? LIGHT_MS : RAMP_MS);
			const ramp = sum(admitted.filter(ramping), "memory");
			// Past its ramp, a command's tmpfs shows in available memory only as far as it has filled it, so the rest of
			// its cap stays claimed.
			const unfilled = admitted
				.filter((entry) => entry.tmpfs !== undefined && !ramping(entry))
				.reduce(
					(total, entry) =>
						total + Math.max(0, entry.tmpfs! - (entry.group === undefined ? 0 : host.tmpfsUsed(entry.group))),
					0,
				);
			// So does a priority caller, which no admission timeout ends, whatever its recorded peak. A tmpfs cap is a
			// hard claim, so it is never cut.
			const need =
				head || lane === "priority" ? Math.min(charge.memory, commandMemory(limits.memory)) + (tmpfs ?? 0) : reserve;
			const available = host.memory();
			read = host.now();
			if (available - ramp - unfilled < need) reason = "memory";
			else if (lane !== "priority" && !head) {
				if (host.pressure() >= PRESSURE) reason = "memory";
				else if (lane === "queue" && cpuStarved(host.cpuPressure())) reason = "load";
			}
		}
		if (reason === null) {
			const at = host.now();
			// A caller descheduled since its reading decides again on a fresh one, which another process may have used.
			// Timed from when the reading returned, so a slow reading, such as a spawn on a busy host, still admits.
			if (at - read > STALE_MS) return false;
			const entry: Admission = { id, at, ...self, ...(lane === "light" && { light: true }) };
			if (!host.publish(ledger, [...others, entry])) return false;
			admission = entry;
			return true;
		}
		transition(reason);
		waiting?.({ reason, ahead: ahead.length, queued: queued.length, running: admitted.length });
		// Only a publish can make room in the queue; a memory waiter would spend a reading, a spawn on macOS, per publish.
		await host.sleep(POLL_MS, signal, reason === "queue" ? ledger.version : undefined);
		return false;
	};

	try {
		for (;;) {
			signal.throwIfAborted();
			if (await turn()) return { id, admission: admission!, waited, expires: self.start === undefined };
		}
	} finally {
		transition();
		if (!admission) release(host, id);
	}
}

/** Marks an admitted command, so nested gated calls inside it run at once. */
const ADMITTED = "QUEST_GATE_ADMITTED";

/**
 * Set to 1 by whatever runs a check that lands PRs, such as a merge queue build
 * or the land daemon's sandbox, so every gate inside the check is admitted with
 * priority (see `admit`).
 */
export const PRIORITY = "QUEST_GATE_PRIORITY";

/**
 * Runs an admitted command with inherited streams and resolves with its exact exit status.
 * Asking to cancel delivers the requested signal to every process the owner holds, unless they
 * already have it (see `forwards`), so each one's own handling of it runs; killing stops them
 * outright.
 */
export type Owner = (
	command: string[],
	env: NodeJS.ProcessEnv,
	cancel: Cancellation,
	report?: ReportMetrics,
) => Promise<number>;

type ReportMetrics = (resources: Partial<CommandMetrics>) => void;

/** Bun exposes the exited child's rusage without sampling its PID or descendants. */
function measuredChild(command: string[], env: NodeJS.ProcessEnv, report: ReportMetrics, detached = false) {
	const { Bun } = globalThis as typeof globalThis & {
		Bun: {
			spawn(options: { cmd: string[]; env: NodeJS.ProcessEnv; detached: boolean; stdio: string[] }): {
				pid: number;
				exited: Promise<number>;
				stdio: (number | null)[];
				kill(signal: NodeJS.Signals): void;
				resourceUsage():
					| {
							cpuTime: { total: bigint; user: bigint; system: bigint };
							maxRSS: number;
					  }
					| undefined;
			};
		};
	};
	const child = Bun.spawn({
		cmd: command,
		env,
		detached,
		stdio: detached ? ["inherit", "inherit", "inherit", "pipe"] : ["inherit", "inherit", "inherit"],
	});
	const exit = child.exited.then((status) => {
		const usage = child.resourceUsage();
		if (usage !== undefined)
			report({
				cpuMs: Number(usage.cpuTime.total) / 1000,
				cpuUserMs: Number(usage.cpuTime.user) / 1000,
				cpuSystemMs: Number(usage.cpuTime.system) / 1000,
				peakMemBytes: usage.maxRSS,
			});
		return status;
	});
	return { child, exit, stop: (name: NodeJS.Signals) => child.kill(name) };
}

/**
 * Run the command as a plain child. `held` says whether an enclosing owner that signals everything
 * it holds, Quest's group owner (see `GROUP`) or a Quest scope, also holds the child. Its signal
 * then already reached the child, and it also kills everything at its second one, so this leaves
 * both to it: a repeated signal, such as the SIGTERM Just forwards to its own child on top of the
 * owner's, is no kill here.
 */
function plain(held: boolean, ipc = false): Owner {
	return async (command, env, cancel, report) => {
		const {
			child,
			exit,
			stop: ask,
		} = report && !ipc && process.platform !== "win32"
			? measuredChild(command, env, report)
			: plainChild(command, env, ipc ? report : undefined);
		const stop = () => {
			if (forwards(cancel.signal, held)) ask(requested(cancel.signal));
		};
		const terminate = () => {
			if (!(held && received(cancel.signal))) child.kill("SIGKILL");
		};
		const cleanup = follow(cancel, stop, terminate);
		try {
			return await exit;
		} finally {
			cleanup();
		}
	};
}

function plainChild(command: string[], env: NodeJS.ProcessEnv, receive?: ReportMetrics) {
	const child = spawn(command[0], command.slice(1), {
		env,
		stdio: receive ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
	});
	if (receive) child.on("message", (metrics) => receive(metrics as Partial<CommandMetrics>));
	const exit = new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, killed) => resolve(code ?? (killed ? 128 + constants.signals[killed] : 1)));
	});
	const stop = (name: NodeJS.Signals) => {
		// Windows would kill a measuring stub before it reports, so ask it to report and then end its job itself.
		if (receive && child.connected) child.send("stop", (error) => error && child.kill(name));
		else child.kill(name);
	};
	return { child, exit, stop };
}

/** Run the command as a plain child, for a caller whose own owner already holds its descendants. */
export const direct: Owner = plain(false);

/** Run the command as a plain child of an enclosing owner that signals everything it holds. */
export const inside: Owner = plain(true);

/**
 * Run the command in its own systemd scope, whose cgroup holds every descendant (see supervise.ts),
 * in the user manager's `background.slice`, whose low CPU weight keeps the desktop session ahead
 * of gated work under contention. Inside a Quest scope, the gate's scope is a sibling bound to
 * `enclosing`, so the enclosing scope keeps its own weight for the session's other work, its
 * owner's kill stops the gate's scope too, and the gate forwards that owner's signals to it.
 */
function background(unit: string, enclosing: string | null, tmpfs: number | undefined): Measuring {
	let used: number | null = null;
	let peak: number | null = null;
	const run: Owner = async (command, env, cancel, report) => {
		peak = null;
		let sampler: ReturnType<typeof setInterval> | undefined;
		let failed = false;
		const sample = (group: string) => {
			if (failed) return;
			try {
				const held = workingSet(group);
				if (held === undefined) return;
				// The cap charges a private tmpfs on top of the recorded peak, so its pages, read as `shmem`, are left out.
				// `shmem` also counts other shared memory, such as memfds and `/dev/shm`, so no more than the cap is.
				const tmpfsPages = tmpfs === undefined ? 0 : Math.min(cgroupStat(group, "shmem"), tmpfs);
				peak = Math.max(peak ?? 0, held - tmpfsPages);
			} catch (error) {
				// The reading only charges later runs, so it never changes how this one ends: leave it unmeasured.
				failed = true;
				peak = null;
				process.stderr.write(`quest gate: cannot sample the command's memory: ${message(error)}\n`);
			}
		};
		// Inside a CI stage, its slice weighs as many consumers as the gate scopes in it (see `ciSliceWeight`).
		const stage = ciSlice(enclosing);
		let stageGroup: string | undefined;
		const weigh = () => {
			if (stage !== undefined && stageGroup !== undefined) weighCiSlice(stage, stageGroup, env);
		};
		try {
			const { status, cpu } = await measuredRun(unit, process.cwd(), command, {
				env: { ...env, [GROUP]: undefined },
				cancel,
				within: enclosing,
				slice: stage ?? BACKGROUND_SLICE,
				// Not sampled on entry, which would read the launcher's shell before the command starts. A run too short
				// for one sample has no peak here, so the gate falls back to the cgroup's `memory.peak`.
				entered(group) {
					stageGroup = dirname(group);
					weigh();
					sampler = setInterval(() => sample(group), SAMPLE_MS);
				},
				resources: report && ((group) => report(cgroupMetrics(group))),
			});
			used = cpu === null ? null : Math.round(cpu / 1000);
			return status;
		} finally {
			clearInterval(sampler);
			if (failed) peak = null;
			weigh();
		}
	};
	return Object.assign(run, { cpu: () => used, peak: () => peak });
}

/** How often a background scope's working set is sampled while its command runs. */
const SAMPLE_MS = 500;

/**
 * The working set of the cgroup `group`: its memory less clean file-backed page cache
 * (`active_file + inactive_file - file_dirty - file_writeback`), which the kernel reclaims
 * without swapping while keeping `anon`, `shmem`/tmpfs, kernel/slab, and dirty pages charged.
 * Undefined once the cgroup is gone or without a memory controller.
 */
export function workingSet(group: string): number | undefined {
	let current: number;
	try {
		current = Number(readFileSync(join(group, "memory.current"), "utf8").trim());
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
	if (!Number.isFinite(current) || current < 0) throw new Error(`gate cannot read ${group}'s memory usage`);
	return Math.max(0, current - reclaimableFileCache(group));
}

/**
 * An owner that also reports what its last run used: the CPU milliseconds, and the peak working set its cgroup held
 * while sampled every SAMPLE_MS (see `workingSet`); null for one it could not read.
 */
export type Measuring = Owner & { cpu(): number | null; peak(): number | null };

/**
 * Run the command in background scope `unit`, a new name, outside any Quest scope, on a private tmpfs of cap `tmpfs`
 * if given (see `background`).
 */
export const scope = (unit: string, tmpfs?: number): Measuring => background(unit, null, tmpfs);

/** Run the command in background scope `unit`, a new name, bound to the Quest scope `enclosing` (see `background`). */
export const bound = (unit: string, enclosing: string, tmpfs?: number): Measuring => background(unit, enclosing, tmpfs);

/**
 * On Windows, run the command under a stub in a kill-on-close Job Object that forbids breakaway
 * (see job.ts), so every descendant stops once the command exits or the gate stops the stub. The
 * stub lowers itself to below-normal priority first, which everything it starts inherits.
 */
const jobChild = plain(false, true);
export const job: Owner = (command, env, cancel, report) =>
	jobChild(...stubbed(command, env, report !== undefined), cancel, report);

/**
 * Run the command as the leader of a new session, whose process group holds every descendant that
 * does not move to another group or session. `nice` lowers its priority, which every descendant
 * inherits, since no cgroup weighs it against the interactive session. Once the command exits, the rest of its group is
 * killed. The session has no controlling terminal: the command keeps its inherited streams, but a
 * terminal's signals reach it only through Quest, which stands in for the terminal: every SIGINT,
 * SIGTERM, and SIGHUP Quest receives goes to the whole group, as a terminal's Ctrl-C would, and
 * Quest inside the group leaves it there (see `GROUP`).
 *
 * No event reports that a process group emptied, so a cancelled run instead waits on a token: the
 * write end of a pipe on the command's descriptor 3 (`TOKEN`), which every descendant holds unless
 * it or a parent closes it, as Bun and Node do for what they start. Its read end ends once every
 * holder has exited, so each one, such as a leaf that outlives the wrappers around it, finishes its
 * own cleanup before the rest of the group is killed, unless a second signal kills it first.
 */
export const group: Owner = async (command, env, cancel, report) => {
	const enclosing = env[GROUP_TREE];
	const tree = mkdtempSync(enclosing ? join(enclosing, "group-") : resolve(tmpdir(), "quest-gate-"));
	try {
		writeFileSync(join(tree, "open"), "");
		// A nested command already inherits the enclosing gate's niceness, which would otherwise add up.
		const argv = enclosing ? command : ["nice", "-n", "10", ...command];
		return await runGroup(
			enclosing ? ["/bin/sh", "-c", REGISTER_GROUP, "quest-gate", ...argv] : argv,
			{ ...env, [GROUP]: "1", [GROUP_TREE]: tree },
			cancel,
			report,
		);
	} finally {
		rmSync(tree, { recursive: true, force: true });
	}
};

/** A private directory through which nested gates attach their groups to the enclosing gate. */
export const GROUP_TREE = "QUEST_GATE_GROUP_TREE";

// Record the group before checking that every owner is open. Teardown closes its marker before reading
// registrations, so a concurrently starting group either appears in the tree or never runs user code.
const REGISTER_GROUP =
	'dir=$QUEST_GATE_GROUP_TREE; mkdir "$dir/$$" || exit 125; ' +
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
	'while [ -f "$dir/open" ]; do case ${dir##*/} in group-*) dir=${dir%/*};; *) exec "$@";; esac; done; exit 125';

function stopGroups(tree: string, pid: number): void {
	rmSync(join(tree, "open"), { force: true });
	signalGroup(pid, "SIGKILL");
	for (const entry of readdirSync(tree)) {
		if (!entry.startsWith("group-")) continue;
		const child = join(tree, entry);
		let registered: string[];
		try {
			registered = readdirSync(child);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const group = registered.find((name) => /^[1-9]\d*$/.test(name));
		if (group !== undefined) {
			// The nested owner might have removed its directory after cleaning up its group.
			try {
				stopGroups(child, Number(group));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
}

/** A cancelled command can close descriptor 3 before its group or nested gates exit. */
function groupStillRuns(tree: string, pid: number): boolean {
	return signalGroup(pid, 0) || readdirSync(tree).some((name) => name.startsWith("group-"));
}

async function runGroup(command: string[], env: NodeJS.ProcessEnv, cancel: Cancellation, report?: ReportMetrics) {
	const { pid, exit, token } = groupChild(command, env, report);
	const released = new Promise<void>((resolve) => {
		token.once("end", resolve);
		token.once("close", resolve);
		token.once("error", () => resolve());
	});
	token.resume(); // Holders' writes are discarded; only the end matters.
	if (pid === undefined) {
		token.destroy();
		return exit; // It never started.
	}
	let signalled = false;
	const stop = () => {
		signalled = true;
		signalGroup(pid, requested(cancel.signal));
	};
	let terminated = false;
	const terminate = () => {
		if (terminated) return;
		terminated = true;
		stopGroups(env[GROUP_TREE]!, pid);
	};
	const cleanup = follow(cancel, stop, terminate);
	let releaseKill: () => void;
	const killed = new Promise<void>((resolve) => {
		releaseKill = () => resolve();
		if (cancel.kill.aborted) resolve();
		else cancel.kill.addEventListener("abort", releaseKill, { once: true });
	});
	try {
		const status = await exit;
		// Every process in the group got the signal, so let each holder finish its own cleanup.
		if (signalled) await Promise.race([released, killed]);
		if (signalled && !received(cancel.signal) && !terminated && groupStillRuns(env[GROUP_TREE]!, pid)) await killed;
		// The group outlives its leader while any member remains, so its ID is not reused yet.
		terminate();
		return status;
	} finally {
		cleanup();
		cancel.kill.removeEventListener("abort", releaseKill!);
		token.destroy();
	}
}

function groupChild(command: string[], env: NodeJS.ProcessEnv, report?: ReportMetrics) {
	if (report) {
		const { child, exit } = measuredChild(command, env, report, true);
		return { pid: child.pid, exit, token: createReadStream("", { fd: child.stdio[TOKEN]! }) };
	}
	const child = spawn(command[0], command.slice(1), {
		env,
		stdio: ["inherit", "inherit", "inherit", "pipe"],
		detached: true,
	});
	const exit = new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, name) => resolve(code ?? 128 + constants.signals[name!]));
	});
	return { pid: child.pid, exit, token: child.stdio[TOKEN] as Readable };
}

/** The descriptor on which the group owner hands its command the token (see `group`). */
const TOKEN = 3;

/**
 * Pick the host's process owner, attaching it to any enclosing gate. Linux normally uses a
 * background scope, which also accounts for CPU and memory. macOS and Linux without a systemd
 * user manager use process groups. Windows uses nested Job Objects. A background scope leaves the pages of a private
 * tmpfs of cap `tmpfs` out of the peak it measures, and comes with its `unit` and its cgroup's `group` (see `Admission`).
 */
export function owner(
	env = process.env,
	cgroup = "/proc/self/cgroup",
	{ explicit = false, tmpfs }: { explicit?: boolean; tmpfs?: number } = {},
): { run: Owner | Measuring; unit?: string; group?: string } {
	// A Quest scope around this process holds the command too, since it shares the cgroup or an ancestor.
	const enclosing = process.platform === "linux" ? questScope(cgroup) : undefined;
	if (process.platform === "win32") return { run: job };
	const name = `quest-gate-${randomUUID()}`;
	if (env[GROUP_TREE]) return { run: group };
	if (enclosing && env[ADMITTED] === "1") {
		return {
			run: async (command, env, cancel, report) => {
				const { status } = await subgroup(enclosing.group, process.cwd(), command, {
					env,
					cancel,
					resources:
						report &&
						((group, peakMemBytes) =>
							report({ ...cgroupMetrics(group), ...(peakMemBytes !== undefined && { peakMemBytes }) })),
				});
				return status;
			},
		};
	}
	const unit = `${name}.scope`;
	if (enclosing) {
		const slice = ciSlice(enclosing.unit);
		return {
			run: bound(unit, enclosing.unit, tmpfs),
			unit,
			group: slice === undefined ? unit : `${slice}/${unit}`,
		};
	}
	if (env[ADMITTED] === "1") return { run: explicit ? group : env[GROUP] === "1" ? inside : direct };
	if (process.platform !== "linux") return { run: group };
	try {
		systemdScopes.check();
		return { run: scope(unit, tmpfs), unit, group: unit };
	} catch {
		return { run: group };
	}
}

/**
 * The user whose `background.slice` holds a command run as scope `unit`, which the slice's cap
 * bounds and sizes the budget of; undefined for a command no scope runs, as without a systemd user manager.
 */
export function sliceUser(unit: string | undefined): number | undefined {
	return unit === undefined ? undefined : process.getuid?.();
}

const notices: Record<Waiting, string> = {
	load: "quest gate: waiting for CPU pressure to ease",
	memory: "quest gate: waiting for free memory",
	queue: "quest gate: waiting for room in the host's CPU budget",
};

/** The line a waiting gate prints, so a caller can tell a draining queue from a hang. */
export const waitNotice = ({ reason, ahead, queued, running }: Wait) =>
	`${notices[reason]} (${ahead} ahead of ${queued} queued, ${running} running)`;

/**
 * Set to `finish` by work on an open PR, such as /quest-iterate and /quest-review, so its commands wait
 * ahead of new work's (see `admit`); `start`, the default, otherwise.
 */
export const STAGE = "QUEST_GATE_STAGE";

/** The tier `env` names in STAGE; an unknown name fails rather than silently queuing as `start`. */
export function stageTier(env: NodeJS.ProcessEnv = process.env): Tier {
	const stage = env[STAGE];
	if (stage === undefined || stage === "" || stage === "start") return "start";
	if (stage === "finish") return "finish";
	throw new Error(`${STAGE} must be finish or start, not ${JSON.stringify(stage)}`);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How `gate` admits its command. */
export interface GateOptions {
	/** The admission ledger and host measures; this user's on this host when omitted. */
	host?: Host;
	/** An internal file for per-unit metrics from an opted-in gate. */
	metricsOut?: string;
	/** Command budget in milliseconds, starting once it is admitted. */
	timeout?: number;
	/** The commands' recent run times; this user's when omitted. */
	runs?: Runs;
	/** The cap in bytes of a private tmpfs to run the command on (see gate-tmpfs.ts); Linux only. */
	tmpfs?: number;
}

/** What one gate observed of its run, for its logs. */
interface Observed {
	/** Verified before admission, refined only if the dev shell reports its environment. */
	command?: string;
	/** Wall-clock milliseconds when the command was admitted. */
	admitted?: number;
	/** The CPU milliseconds the command used, where its owner measured them. */
	cpu?: number | null;
	/** How the outermost gate was admitted, or waited to be. */
	lane?: Lane;
	waitReason?: Waiting;
	/** What its admission waited on. */
	waited?: GateWaited;
	resources?: Partial<CommandMetrics>;
	/** The most working set a sample of the command's scope saw, where its owner sampled one. */
	workingSet?: number | null;
}

// A private file survives pure shells without reserving a descriptor in the command. Disable tracing before
// expanding either variable, even in a nix-shell --run with tracing already enabled.
const CAPTURE = String.raw`set +x; printf '%s\0%s\0' "$PATH" "$PWD"`;

function shellProbe(command: string[]) {
	const nix = unwrap(command).nix;
	if (!nix || process.platform === "win32") return;
	const { start } = nix;
	const legacy = nix.argv.length === 1;
	// A leading dash could be interpreted as an option to exec.
	if (!legacy && command[start]!.startsWith("-")) return;
	const dir = mkdtempSync(resolve(tmpdir(), "quest-gate-"));
	const file = join(dir, "shell");
	try {
		writeFileSync(file, "", { flag: "wx", mode: 0o600 });
		const execution = [...command];
		if (legacy) {
			// Keep --run in Nix's own shell, including its functions, options and positional parameters.
			execution[start] = `(${CAPTURE}) >'${file.replaceAll("'", "'\\''")}' || :\n${command[start]}`;
		} else {
			execution.splice(start, 0, "/bin/sh", "-c", `${CAPTURE} >"$1" || :; shift; exec "$@"`, "sh", file);
		}
		return { execution, file, dir };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/** Run from the CLI. A cancelled command reports its cancellation. */
export async function gate(command: string[], options: GateOptions = {}): Promise<number> {
	const outermost = process.env[ADMITTED] !== "1";
	// A nested gate runs inside an already admitted command, so nothing would charge or check its cap.
	if (options.tmpfs !== undefined && !outermost)
		throw new Error("--tmpfs needs an outermost gate, whose admission charges its cap; this one is nested");
	const started = Date.now();
	const output = process.platform === "win32" ? undefined : options.metricsOut;
	const consent = outermost || output !== undefined ? hostMetricsConsent() : undefined;
	const metricsOut = consent ? output : undefined;
	if (metricsOut !== undefined && !isAbsolute(metricsOut)) throw new Error("--metrics-out must be an absolute path");
	const waits = outermost && envSessions().length > 0;
	// Read now: the command may remove its own directory.
	const directory = process.cwd();
	let source: ReturnType<typeof gateSource> | undefined;
	if (outermost && consent) {
		try {
			source = gateSource(command, directory, process.env);
		} catch (error) {
			warnHostMetrics(error);
		}
	}
	const cancel = interrupts();
	const observed: Observed = {};
	if (waits || source) observed.command = argvName(command, runs(process.env, directory), null);
	const collect = source !== undefined || metricsOut !== undefined;
	try {
		let status: number;
		let failure: unknown;
		try {
			const lifetime = gateLifetime(cancel);
			let tmpfs: Tmpfs | undefined;
			try {
				tmpfs = options.tmpfs === undefined ? undefined : privateTmpfs(options.tmpfs);
				status = await gated(command, options, outermost, cancel, observed, collect, lifetime.start, tmpfs);
			} finally {
				lifetime.close();
				tmpfs?.close();
			}
		} catch (error) {
			failure = error;
			// The status the CLI exits with for a gate's own failure.
			status = 1;
		}
		const now = Date.now();
		const ended = isoTime(now);
		const start = isoTime(started);
		const admitted = observed.admitted === undefined ? null : isoTime(observed.admitted);
		const persist = async (write: () => void | Promise<void>) => {
			try {
				await write();
			} catch (error) {
				// A cancelled run exits as it would have, logged or not.
				if (cancel.signal.aborted) process.stderr.write(`quest gate: ${message(error)}\n`);
				else {
					failure = failure === undefined ? error : new Error(`${message(failure)}; ${message(error)}`);
					status = 1;
				}
			}
		};
		if (waits)
			await persist(() =>
				logWait(
					{
						kind: "gate",
						command: observed.command!,
						start,
						admitted,
						end: ended,
						cpu: observed.cpu ?? null,
						waited: observed.waited ?? null,
					},
					{ cwd: directory },
				),
			);
		const resources = observed.resources ?? {};
		if (consent && collect) {
			const write = () =>
				consent(() => {
					try {
						if (source !== undefined)
							logHostRun(
								{
									kind: "gate",
									...source,
									command: observed.command!,
									start,
									admitted,
									end: ended,
									waitReason: observed.waitReason ?? null,
									...(observed.waited && { waited: observed.waited }),
									exit: status,
									cancelled: cancel.signal.aborted,
									...commandMetrics(resources),
									peakWorkingSetBytes: observed.workingSet ?? null,
									lane: observed.lane ?? null,
								},
								now,
								process.env,
							);
					} catch (error) {
						warnHostMetrics(error);
					}
					if (metricsOut !== undefined && observed.resources !== undefined)
						writeFileSync(metricsOut, `${JSON.stringify(unitMetrics(resources))}\n`, {
							mode: 0o600,
							flag: "wx",
						});
				});
			// Host metrics never change the measured command's outcome; a task runner reads a missing file as unmeasured.
			await write().catch(warnHostMetrics);
		}
		if (failure !== undefined) throw failure;
		return status;
	} finally {
		cancel.close();
	}
}

/** Admit the command unless nested, then run it, noting what the logs need in `observed`. */
async function gated(
	command: string[],
	options: GateOptions,
	outermost: boolean,
	cancel: ReturnType<typeof interrupts>,
	observed: Observed,
	collect: boolean,
	startDeadline: (timeout: number | undefined) => void,
	tmpfs: Tmpfs | undefined,
): Promise<number> {
	const { run, unit, group } = owner(process.env, undefined, {
		explicit: options.timeout !== undefined,
		tmpfs: tmpfs?.size,
	});
	let admitted: { host: Host; id: string; admission: Admission; expires: boolean; at: number } | undefined;
	let learned: number | undefined;
	let usable: number | undefined;
	// Read now: the command may remove its own directory.
	const work: Work = { command, cwd: process.cwd(), units: process.env.QUEST_UNITS };
	const history = outermost ? (options.runs ?? fileRuns()) : undefined;
	// A nested invocation executes inside the already admitted command.
	if (history !== undefined) {
		const tier = stageTier();
		// The place last printed for each reason, so a caller flipping between them is not reprinted every poll.
		const shown = new Map<Waiting, number>();
		try {
			const notice = (wait: Wait) => {
				if (collect) observed.waitReason ??= wait.reason;
				if (shown.get(wait.reason) === wait.ahead) return;
				shown.set(wait.reason, wait.ahead);
				process.stderr.write(`${waitNotice(wait)}\n`);
			};
			const user = sliceUser(unit);
			const host = options.host ?? fileHost(claimDirectory(), Date.now, user);
			const limits = hostLimits(undefined, usableMemory(user));
			usable = limits.memory;
			// A cache that cannot be read charges the command as cold, and it waits in the queue.
			const recent = advisory(() => history.read(work)) ?? [];
			observed.waited = { load: 0, queue: 0, memory: 0 };
			observed.lane =
				process.env[PRIORITY] === "1" ? "priority" : light(recent) ? "light" : quick(recent) ? "quick" : "queue";
			const { id, admission, expires } = await admit(limits, host, cancel.signal, {
				waiting: notice,
				lane: observed.lane,
				tier,
				charge: charge(recent, coldCharge(limits)),
				waited: observed.waited,
				...(tmpfs !== undefined && { tmpfs: tmpfs.size, group }),
			});
			learned = deadline(recent);
			admitted = { host, id, admission, expires, at: performance.now() };
			observed.admitted = Date.now();
		} catch (error) {
			if (cancel.signal.aborted) return cancelled(cancel.signal);
			throw error;
		}
	}
	if (options.timeout === undefined && learned !== undefined && learned > DEFAULT_TIMEOUT)
		process.stderr.write(
			`quest gate: deadline ${Math.ceil(learned / 60_000)} minutes, learned from this command's recent successes\n`,
		);
	startDeadline(options.timeout ?? (outermost ? (learned ?? DEFAULT_TIMEOUT) : undefined));
	if (cancel.signal.aborted) {
		if (admitted !== undefined) release(admitted.host, admitted.id);
		return cancelled(cancel.signal);
	}
	// An admission recorded without a start, as on Windows, is kept by refreshing it while the command runs.
	const holding = new AbortController();
	const held = admitted?.expires
		? hold(admitted.host, admitted.admission, holding.signal).then(
				() => undefined,
				(error: unknown) => ({ error }),
			)
		: undefined;
	const env: NodeJS.ProcessEnv = { ...process.env, [ADMITTED]: "1" };
	// mbx otherwise takes its configured priority, which agents' hosts may lower.
	if (process.env[PRIORITY] === "1") env.MBX_SCHEDULER_PRIORITY ??= "normal";
	if (tmpfs !== undefined) env[TMPFS_ENV] = tmpfs.path;
	let result: number;
	let ran: number | undefined;
	let probe: ReturnType<typeof shellProbe>;
	try {
		if (observed.command !== undefined) {
			try {
				probe = shellProbe(command);
			} catch {
				process.stderr.write("quest gate: cannot prepare dev-shell command observation\n");
			}
		}
		const execution = probe?.execution ?? command;
		result = await run(
			tmpfs === undefined ? execution : tmpfs.wrap(execution),
			env,
			cancel,
			// An outermost gate measures every run, which charges the command's next ones.
			collect || history !== undefined
				? (metrics) => {
						observed.resources = metrics;
					}
				: undefined,
		);
	} finally {
		// A monotonic clock, so a wall clock step never passes a long run for a short one.
		if (admitted !== undefined) ran = performance.now() - admitted.at;
		holding.abort();
		// The next caller starts now, not once this gate has logged the run and exited.
		if (admitted !== undefined) release(admitted.host, admitted.id);
		if ("cpu" in run) observed.cpu = run.cpu();
		if ("peak" in run) observed.workingSet = run.peak();
		if (probe) {
			try {
				const [path, pwd, end] = readFileSync(probe.file, "utf8").split("\0");
				if (path !== undefined && pwd && isAbsolute(pwd) && end === "") {
					const PATH = path
						.split(":")
						.map((entry) => resolve(pwd, entry))
						.join(":");
					observed.command = argvName(command, runs(process.env, work.cwd), runs({ PATH }, pwd));
				}
			} catch {
				process.stderr.write("quest gate: cannot read dev-shell command observation\n");
			} finally {
				rmSync(probe.dir, { recursive: true, force: true });
			}
		}
	}
	const failed = await held;
	if (history !== undefined && ran !== undefined && usable !== undefined) {
		const cpuMs = observed.resources?.cpuMs ?? observed.cpu ?? null;
		// A background scope samples its working set, as `memory.peak` counts file cache too, and falls back to that peak for
		// a run too short to sample; other owners report peaks.
		const memory = ("peak" in run ? run.peak() : null) ?? observed.resources?.peakMemBytes ?? null;
		// A run whose use could not be read teaches nothing, so the command keeps the charge it had.
		if (cpuMs !== null && memory !== null) {
			const usage = recordedUsage({
				result,
				ran,
				aborted: cancel.signal.aborted,
				reason: cancel.signal.reason,
				cpuMs,
				memory,
				usable,
				oomKills: observed.resources?.oomKills,
			});
			if (usage !== null) advisory(() => history.record(work, usage));
		}
	}
	if (cancel.signal.aborted) return cancel.signal.reason === EXPIRED ? 124 : cancelled(cancel.signal);
	if (failed) throw failed.error;
	return result;
}

/**
 * The share of usable memory a runaway-terminated run (OOM, POSIX SIGKILL, or
 * gate deadline expiry) may teach as a future memory charge: high enough for
 * honest heavy retries to learn past coldCharge, while low enough that one
 * runaway peak cannot head-of-line block the host's gate queue for days.
 */
export const RUNAWAY_MEMORY_SHARE = 4;

/**
 * The usage a finished run records into gate history, or null when it should
 * not be recorded. Succeeded runs, runs of at least LIGHT_MS, and OOM/SIGKILL
 * runs all record so quick and light status is revoked and honest retries keep their
 * measured CPU, while runaway-terminated runs (kernel cgroup OOM, POSIX
 * SIGKILL such as systemd-oomd, or gate deadline expiry) cap recorded memory
 * at usable / RUNAWAY_MEMORY_SHARE and never mark ok: true.
 */
export function recordedUsage({
	result,
	ran,
	aborted,
	reason,
	cpuMs,
	memory,
	usable,
	oomKills,
	platform = process.platform,
}: {
	result: number;
	ran: number;
	aborted: boolean;
	reason: unknown;
	cpuMs: number;
	memory: number;
	usable: number;
	oomKills?: number | null;
	platform?: NodeJS.Platform;
}): Usage | null {
	const ok = result === 0 && !aborted;
	const killed = (oomKills ?? 0) > 0 || (platform !== "win32" && result === 128 + constants.signals.SIGKILL);
	const expired = aborted && reason === EXPIRED;
	if (!ok && !killed && ran < LIGHT_MS) return null;
	const cap = Math.floor(usable / RUNAWAY_MEMORY_SHARE);
	return {
		ms: ran,
		cpu: ran > 0 ? cpuMs / ran : 0,
		memory: killed || expired ? Math.min(memory, cap) : memory,
		ok: ok && !killed,
	};
}

/** What the run cache's `use` returns, or undefined after warning where the cache fails, as on a full disk. */
function advisory<T>(use: () => T): T | undefined {
	try {
		return use();
	} catch (error) {
		process.stderr.write(`quest gate: run cache: ${message(error)}\n`);
		return undefined;
	}
}
