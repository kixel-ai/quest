// Host-wide command admission, sized from the host itself: every platform waits
// for CPU load and free memory before starting the command. Linux measures the
// CPUs busy; elsewhere the 1-minute load average stands in for them. The gate then owns
// the command's descendants until they stop, and holds nothing else while it runs.
import { CString, dlopen, FFIType, ptr, read } from "bun:ffi";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	createReadStream,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, constants, cpus, hostname, loadavg, tmpdir, totalmem, userInfo } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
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
} from "./interrupt";
import { stubbed } from "./job";
import { commandMetrics, gateSource, isoTime, logHostRun, unitMetrics } from "./host-runs";
import { hostMetricsConsent, warnHostMetrics } from "./telemetry-config";
import { type CommandMetrics, type WaitReason, argvName } from "@kixel-ai/quest-core/core";
import { runs } from "./program";
import { envSessions, logWait } from "./waits";
import { cgroupMetrics, cgroupUsage, measuredRun, questScope, startTime, subgroup, systemdScopes } from "./supervise";
import { DEFAULT_TIMEOUT, EXPIRED, gateLifetime } from "./gate-lifetime";
import { filePeaks, type Peaks, reservation, type Work } from "./gate-peaks";

/**
 * One admitted command: a unique id, the wall-clock time it was admitted, and the process ID of
 * the gate that runs it, which holds a slot until that command ends, with when that gate started
 * (see `processStart`), so a reused process ID holds nothing. `queued` marks a caller still
 * waiting for its turn instead, as of `at`: it holds a place in the queue, the ledger's order of
 * queued entries, and no slot. `cores` is the most CPUs the command kept busy over any
 * SETTLE_MS of the last PEAK_MS, `group` the cgroup of its systemd scope, from which other
 * gates read the memory it holds now, and `memory` the most bytes it held at a sample, where its
 * gate measures them (see `measure`). `reserve` is the memory a queued or admitted command claims until its scope
 * reports what it holds, from its recent peaks (see gate-peaks.ts), or one command's memory where absent.
 */
export interface Admission {
	id: string;
	at: number;
	pid?: number;
	queued?: boolean;
	start?: string;
	cores?: number;
	group?: string;
	memory?: number;
	reserve?: number;
}

/** One version of the host's admission ledger and queue. Versions only grow; 0 is the empty ledger. */
export interface Ledger {
	version: number;
	admissions: Admission[];
}

/** The machine-wide inputs to load admission, replaceable in tests. */
export interface Host {
	/**
	 * The host's CPU load in CPUs, or undefined until it can be measured: on Linux the CPUs busy
	 * lately plus the runnable tasks waiting for one (see `cpuLoad`), which each call also samples
	 * for every gate on the host, elsewhere the 1-minute load average.
	 */
	load(): number | undefined;
	/**
	 * How long, in milliseconds, an admission counts as one more unit of load: about as long as `load` takes to
	 * reflect a new command (see RECENT_MS and LOADAVG_RECENT_MS).
	 */
	recent: number;
	/**
	 * The most CPUs the host kept busy over a span in the last minute on Linux (see `cpuLoad`), which caps the sum
	 * of the running commands' own peaks; undefined where the host keeps no such history, which leaves it uncapped.
	 */
	peak(): number | undefined;
	/** Bytes available to a new command without swapping. */
	memory(): number;
	/** Wall-clock milliseconds, shared by every process on the host. */
	now(): number;
	/** Whether the gate that recorded this admission still runs its command. */
	running(admission: Admission): boolean;
	/** The newest ledger. */
	ledger(): Ledger;
	/**
	 * Atomically publish `admissions` as the version after `base`. False when another caller
	 * published since `base` was read, so the caller reads the ledger again and decides afresh.
	 */
	publish(base: Ledger, admissions: Admission[]): boolean;
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	/** CPU microseconds the processes in cgroup `group` have used, or undefined once it is gone. */
	usage(group: string): number | undefined;
	/** Whether the kernel accounts memory to cgroups, so other callers can read a scope's from its cgroup. */
	accountsMemory(): boolean;
	/**
	 * Bytes cgroup `group` holds now, less the inactive file cache that available memory already counts as free, or
	 * undefined once it is gone.
	 */
	held(group: string): number | undefined;
}

export interface Limits {
	/** The highest CPU load that still admits a command. */
	load: number;
	/** The least available memory, in bytes, that still admits a command. */
	memory: number;
}

export type Waiting = WaitReason;

/**
 * Milliseconds a caller waited while the host's CPUs, or its memory, had no room for it and every caller queued
 * ahead of it; a wait both lacked counts toward each. A `queue` wait counts toward what held the queue; the spacing
 * between admissions and the first CPU sample count toward neither.
 */
export interface Waited {
	load: number;
	memory: number;
}

/**
 * Admissions that only fit the host's raw load and memory, not its headroom,
 * start at least this far apart, so each one's load can begin to show. Linux
 * measures busy CPUs over about this long.
 */
export const SETTLE_MS = 5000;

/**
 * How long an admission counts against the host's headroom where the load is Linux's busy CPUs and run queue: about
 * long enough for those and available memory to reflect a new command's start. Its full peak takes longer to show;
 * PEAK_MS guards that once it runs.
 */
export const RECENT_MS = 15_000;

/**
 * How long an admission counts against the host's headroom where the load is the 1-minute load average, which takes
 * about this long to reflect a new command. Windows reports no load average, so there admissions alone measure it,
 * and they count this long too.
 */
export const LOADAVG_RECENT_MS = 60_000;

/**
 * How long a running command, and on Linux the host, count at their busiest, so a lull between phases frees nothing,
 * and how long a running command's reservation counts against available memory while it ramps up.
 */
export const PEAK_MS = 60_000;

/** The step a command's recorded memory peak rounds up to, so a growing build rewrites the ledger only per step. */
export const MEMORY_STEP = 64 * 1024 * 1024;

/** The shortest span busy CPUs are measured over; a caller with no sample this old waits this long for one. */
export const CPU_SAMPLE_MS = 1000;

/** The memory a gated build or test stack with no recorded peak is assumed to need. */
export const COMMAND_MEMORY = 2 * 2 ** 30;

/** Usable memory: physical RAM, or a smaller cgroup/container limit. */
export function usableMemory(uid?: number): number {
	if (process.platform === "linux") return linuxMemory({ uid }).total;
	const constrained = process.constrainedMemory?.() ?? 0;
	return constrained > 0 ? Math.min(totalmem(), constrained) : totalmem();
}

/**
 * Derive the limits from the host: no configuration. The load counts every
 * CPU of the host, including ones outside this process's affinity, and its
 * limit is two per host CPU, so commands that wait on I/O or on each other overlap.
 * A cold admission reserves one command's memory, though never more than a
 * quarter of a small host's RAM; one with recorded peaks reserves from those (see `reservation`).
 */
export function hostLimits(
	processors = Math.max(availableParallelism(), cpus().length),
	memory = usableMemory(),
): Limits {
	return {
		load: 2 * processors,
		memory: Math.min(COMMAND_MEMORY, memory / 4),
	};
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
		throw new Error(
			`gate cannot read ${BACKGROUND_SLICE}'s memory cap: ${show.error?.message ?? show.stderr.trim()}`,
		);
	return (shownSlice = show.stdout);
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
 * Count reclaimable host cache and the headroom of every enclosing memory cgroup. With `uid`,
 * a command that runs in that user's `background.slice` also counts the slice's headroom, so a
 * slice at its cap reads as full however much the host and the caller's own cgroups have free.
 * Its cap bounds `total` too, so a command's budget (see `hostLimits`) fits under it.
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
					if (!Number.isFinite(current) || current < 0)
						throw new Error("gate cannot read Linux cgroup memory usage");
					// Usage includes inactive file cache, which the kernel reclaims without
					// swapping; subtract it, as container runtimes do for their working set.
					const used = Math.max(0, current - cgroupStat(group, "inactive_file"));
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
	const path = /^0::(.*)$/m.exec(readFileSync(join(proc, "self/cgroup"), "utf8"))?.[1];
	if (path === undefined) throw new Error("gate needs the unified cgroup hierarchy (cgroup v2)");
	bound(resolve(cgroups), path);
	// The slice need not enclose the caller, as for a login session outside the user manager.
	if (uid !== undefined && existsSync(join(cgroups, "cgroup.controllers"))) {
		const slice = `/user.slice/user-${uid}.slice/user@${uid}.service/${BACKGROUND_SLICE}`;
		// The slice has no cgroup until a scope first runs in it, as after login, though systemd
		// caps it from then, and it may vanish again: ask systemd whenever its own limits went
		// unread (see `showSlice`). Nothing runs in it then, so its cap is all its headroom. Once
		// it exists its files answer. A walk from a slice that does not
		// exist still reads its ancestors' limits.
		if (!bound(resolve(cgroups), slice)) {
			const cap = sliceCap(show(uid));
			total = Math.min(total, cap);
			available = Math.min(available, cap);
		}
	}
	return { total, available };
}

/** One reading of `/proc/stat`'s aggregate CPU time, in clock ticks, at wall-clock `at`. */
interface CpuSample {
	at: number;
	busy: number;
	total: number;
}

/**
 * The CPUs busy now, over the span closest to SETTLE_MS, and at peak, the most over any such span in the last
 * PEAK_MS, the current one included, from `proc`'s `stat` and the samples every gate on the host shares in `file`,
 * which this call adds to: user, nice, system, IRQ, and steal time count, idle and I/O wait do not, so tasks blocked
 * on disk leave their CPUs free. Undefined while no sample is at least CPU_SAMPLE_MS old.
 *
 * Busy CPUs top out at the CPU count however much more work is runnable, so the load now also counts the runnable
 * tasks beyond the CPU count, from `stat`'s `procs_running` at this reading, which wait for a CPU: a saturated host
 * with a long run queue reads over the load limit of twice its CPUs (see `hostLimits`). The peak counts busy CPUs
 * only, as it caps what the running commands kept busy (see `busiest`).
 */
export function cpuLoad(proc: string, file: string, now: number): { now: number; peak: number } | undefined {
	const stat = readFileSync(join(proc, "stat"), "utf8");
	// user nice system idle iowait irq softirq steal; guest time is already in user and nice.
	const fields = /^cpu +(\d+(?: +\d+){7})/m.exec(stat)?.[1]?.split(/ +/).map(Number);
	const cpus = stat.match(/^cpu\d+ /gm)?.length ?? 0;
	const runnable = Number(/^procs_running (\d+)$/m.exec(stat)?.[1]);
	if (fields === undefined || cpus === 0 || !Number.isInteger(runnable))
		throw new Error(`gate cannot read Linux CPU time from ${join(proc, "stat")}`);
	const total = fields.reduce((sum, ticks) => sum + ticks, 0);
	const current: CpuSample = { at: now, busy: total - fields[3]! - fields[4]!, total };
	// A clock stepped backward dates samples in the future; they are dropped with the stale ones.
	const samples = readSamples(file).filter((sample) => sample.at <= now && sample.at > now - PEAK_MS - 2 * SETTLE_MS);
	const newest = samples.at(-1);
	if (newest === undefined || newest.at <= now - CPU_SAMPLE_MS) {
		mkdirSync(dirname(file), { recursive: true });
		const draft = `${file}.${randomUUID()}.tmp`;
		writeFileSync(draft, JSON.stringify([...samples, current]));
		// Concurrent callers each replace the file whole, so a lost sample only shortens the history.
		renameSync(draft, file);
	}
	const busy = (end: CpuSample) => busyBefore(samples, end, cpus);
	const latest = busy(current);
	if (latest === undefined) return undefined;
	const peak = samples
		.filter((sample) => sample.at > now - PEAK_MS)
		.reduce((most, sample) => Math.max(most, busy(sample) ?? 0), latest);
	return { now: latest + Math.max(0, runnable - cpus), peak };
}

/**
 * The CPUs busy over the span ending at `end`, from the earlier sample closest to SETTLE_MS before it, at least
 * CPU_SAMPLE_MS and at most twice SETTLE_MS older; undefined without one, or for counters that ran backward, as in
 * a sample from another boot.
 */
function busyBefore(samples: CpuSample[], end: CpuSample, cpus: number): number | undefined {
	const base = samples
		.filter((sample) => sample.at <= end.at - CPU_SAMPLE_MS && sample.at > end.at - 2 * SETTLE_MS)
		.reduce<CpuSample | undefined>(
			(best, sample) =>
				best === undefined || Math.abs(end.at - sample.at - SETTLE_MS) < Math.abs(end.at - best.at - SETTLE_MS)
					? sample
					: best,
			undefined,
		);
	if (base === undefined) return undefined;
	const ticks = end.total - base.total;
	const busy = end.busy - base.busy;
	if (ticks <= 0 || busy < 0) return undefined;
	return (busy / ticks) * cpus;
}

/** The CPU samples in `file`, oldest first, or none where it is missing or malformed. */
function readSamples(file: string): CpuSample[] {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const valid =
		Array.isArray(value) &&
		value.every((sample: Partial<CpuSample>) =>
			[sample?.at, sample?.busy, sample?.total].every((number) => Number.isFinite(number)),
		);
	return valid ? (value as CpuSample[]) : [];
}

/**
 * Whether the kernel accounts memory to cgroups (cgroup v2's `memory.current`), as read from this
 * process's own cgroup, so a gate decides once rather than at each scope's every sample.
 */
export function memoryCgroups(proc = "/proc", cgroups = "/sys/fs/cgroup"): boolean {
	if (process.platform !== "linux") return false;
	const path = /^0::(\/.*)$/m.exec(readFileSync(join(proc, "self/cgroup"), "utf8"))?.[1];
	return path !== undefined && existsSync(join(cgroups, path, "memory.current"));
}

/**
 * What a scope's cgroup holds, less inactive file cache, or undefined once systemd removed it. Not `memory.peak`,
 * which counts every file the command read or wrote as held: a build's file cache alone fills its slice.
 */
function cgroupHeld(group: string): number | undefined {
	try {
		const file = join(group, "memory.current");
		const current = Number(readFileSync(file, "utf8").trim());
		if (!Number.isSafeInteger(current) || current < 0) throw new Error(`cannot read ${file}`);
		// Cache reclaimed after the total is read only overcounts what the command holds, which admits less.
		return Math.max(0, current - cgroupStat(group, "inactive_file"));
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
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
			if (code !== 0)
				throw new Error(`gate cannot look up the account's home: getpwuid_r failed with errno ${code}`);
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
 * one still runs, and would drop that gate's admission its recent window after it was admitted.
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
export const LEDGER_VERSION = 2;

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

/** A version cut short, as by power loss, is read as empty: its commands ended with the host. */
function parse(text: string): Admission[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return [];
	}
	const valid =
		Array.isArray(value) &&
		value.every(
			(entry: Partial<Admission>) =>
				typeof entry?.id === "string" &&
				Number.isFinite(entry?.at) &&
				(entry.pid === undefined || (Number.isSafeInteger(entry.pid) && entry.pid > 0)) &&
				(entry.queued === undefined || entry.queued === true) &&
				(entry.start === undefined || typeof entry.start === "string") &&
				(entry.cores === undefined || (Number.isSafeInteger(entry.cores) && entry.cores >= 0)) &&
				(entry.memory === undefined || (Number.isSafeInteger(entry.memory) && entry.memory >= 0)) &&
				(entry.reserve === undefined || (Number.isSafeInteger(entry.reserve) && entry.reserve >= 0)) &&
				// Only a gate scope's cgroup, which other gates read memory files from.
				(entry.group === undefined ||
					(typeof entry.group === "string" &&
						entry.group.startsWith("/sys/fs/cgroup/") &&
						posix.normalize(entry.group) === entry.group &&
						/\/quest-gate-[\w-]+\.scope$/.test(entry.group))),
		);
	return valid ? (value as Admission[]) : [];
}

/** Whether a process with this ID exists on the host. A reused ID reads as alive, which only defers to load. */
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

/** The file in the ledger's directory holding the host's recent CPU samples (see `cpuLoad`). */
const CPU_FILE = "cpu";

/**
 * The ledger is a directory of numbered versions, each the JSON list of recent
 * admissions. A caller publishes version N + 1 by linking a complete draft to
 * that name, which only one caller can create. No lock is held, so a caller
 * that dies at any point leaves nothing that blocks the others. A `uid` says the commands run
 * in that user's `background.slice`, whose headroom bounds the host's memory (see `linuxMemory`).
 */
export function fileHost(directory: string, now = Date.now, uid?: number): Host {
	const path = (version: number) => join(directory, String(version));
	let accounted: boolean | undefined;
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
	const ledger = (): Ledger => {
		for (;;) {
			const version = latest();
			if (version === 0) return { version, admissions: [] };
			try {
				return { version, admissions: parse(readFileSync(path(version), "utf8")) };
			} catch (error) {
				// Superseded and pruned since the listing: gone, or on Windows refusing reads while it is removed.
				if (latest() === version) throw error;
			}
		}
	};
	const recent = process.platform === "linux" ? RECENT_MS : LOADAVG_RECENT_MS;
	return {
		recent,
		load: () =>
			process.platform === "linux" ? cpuLoad("/proc", join(directory, CPU_FILE), now())?.now : loadavg()[0],
		peak: () =>
			process.platform === "linux" ? cpuLoad("/proc", join(directory, CPU_FILE), now())?.peak : undefined,
		// macOS counts reclaimable cache as used, so only its load is gated.
		memory: () =>
			process.platform === "darwin"
				? Infinity
				: process.platform === "linux"
					? linuxMemory({ uid }).available
					: process.availableMemory(),
		now,
		running: (admission) =>
			admission.pid !== undefined &&
			alive(admission.pid) &&
			(admission.start === undefined || processStart(admission.pid) === admission.start),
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
				(added.length > 0 &&
					added.every((admission) => newest.admissions.some(({ id }) => id === admission.id)));
			if (!kept) {
				remove(path(version));
				return false;
			}
			// Older versions, and drafts left by callers that died before publishing.
			for (const name of readdirSync(directory)) {
				const file = join(directory, name);
				try {
					if (/^\d+$/.test(name) ? Number(name) < newest.version : statSync(file).mtimeMs < now() - recent)
						remove(file);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			return true;
		},
		sleep: (ms, signal) => sleep(ms, undefined, { signal }),
		// Null once the scope ended, and systemd removed its cgroup.
		usage: (group) => cgroupUsage(group) ?? undefined,
		accountsMemory: () => (accounted ??= memoryCgroups()),
		held: cgroupHeld,
	};
}

/**
 * The memory a caller is admitted against while the `running` admissions hold the host, those admitted within
 * PEAK_MS not yet fully reflected in it, as a build's setup can take longer than the recent window. `memory` is the host's available memory less what each
 * running command's peak, the most its gate saw it hold, adds beyond what it holds now, which
 * available memory already reflects. `reserved` is what those running admissions take from it
 * on top: each one's reservation (see `reserveOf`), or for a measured one, what the larger of that
 * and its peak adds beyond what it holds now, less what `memory` already took. A command that ended,
 * its gate gone or its scope removed, freed its memory, which available memory shows at once, so it
 * takes nothing.
 */
function standing(limits: Limits, host: Host, running: Admission[]) {
	const since = host.now() - PEAK_MS;
	let grows = 0;
	let reserved = 0;
	for (const admission of running) {
		const isRecent = admission.at > since;
		if (admission.group === undefined) {
			// Not measured yet, or on a host whose kernel accounts no memory to cgroups.
			if (isRecent) reserved += reserveOf(limits, admission);
			continue;
		}
		const current = host.held(admission.group);
		if (current === undefined) continue;
		const peak = Math.max(current, admission.memory ?? 0);
		const growth = peak - current;
		grows += growth;
		if (isRecent) reserved += Math.max(0, Math.max(peak, reserveOf(limits, admission)) - current) - growth;
	}
	return { memory: host.memory() - grows, reserved };
}

/** The memory an admission or queued caller claims before its scope reports any: its `reserve`, else one command's. */
function reserveOf(limits: Limits, admission: Admission): number {
	return admission.reserve ?? limits.memory;
}

/** The ledger's queued callers still waiting, and its running and recent admissions, as `host` reads them now. */
function snapshot(host: Host) {
	const ledger = host.ledger();
	const now = host.now();
	const live = ledger.admissions.filter((admission) => host.running(admission));
	const queued = live.filter(
		(admission) => admission.queued && (admission.start !== undefined || admission.at > now - host.recent),
	);
	const admissions = ledger.admissions.filter((admission) => !admission.queued);
	const running = admissions.filter((admission) => live.includes(admission));
	const recent = admissions.filter((admission) => admission.at > now - host.recent);
	return { queued, running, recent };
}

/** How many admitted commands the gate's ledger holds running, and how many callers wait queued. */
export function gateSlots(host: Host): { running: number; queued: number } {
	const { running, queued } = snapshot(host);
	return { running: running.length, queued: queued.length };
}

/**
 * The CPUs the running commands count for through a lull: the sum of the most each kept busy in the last minute,
 * capped at the most the host kept busy then, so commands that took turns on the same CPUs count them once, and a
 * command that ended counts for nothing.
 */
function busiest(host: Host, running: Iterable<Admission>): number {
	let sum = 0;
	for (const admission of running) sum += admission.cores ?? 0;
	return sum === 0 ? 0 : Math.min(sum, host.peak() ?? Infinity);
}

/**
 * Whether the host's memory has room for a command arriving now even with `reserved` more recent
 * admissions counted against it: work admitted elsewhere that has not reached the gate yet, such
 * as an agent still reading (see admission.ts). Neither load nor the gate's queue counts, so work
 * waiting for CPUs never holds back what only needs memory.
 */
export function memoryRoom(limits: Limits, host: Host, reserved: number): boolean {
	const { memory, reserved: recentMemory } = standing(limits, host, snapshot(host).running);
	return memory - recentMemory - reserved * limits.memory >= limits.memory;
}

/**
 * Why a command arriving now would wait, or null when the gate would admit it at once even with
 * `reserved` more recent admissions counted against the headroom, for hosts whose memory alone
 * cannot bound that work (see admission.ts). It counts every queued caller as ahead, and never the
 * spaced admissions `admit` grants on raw room, which would pass the reserved work one by one. Like
 * the gate, it admits a lone arrival whatever the load: with nothing gated running, recent, queued,
 * or reserved, the load is work no gate can wait out.
 */
export function room(limits: Limits, host: Host, reserved: number): Waiting | null {
	const { queued: waiting, running, recent } = snapshot(host);
	const queued = waiting.length;
	const measured = host.load();
	if (measured === undefined) return "load";
	const used = busiest(host, running);
	const load = running.length > 0 ? Math.max(measured, used) : Math.min(measured, limits.load);
	const { memory, reserved: recentMemory } = standing(limits, host, running);
	if (load > limits.load || used >= limits.load) return "load";
	if (memory < limits.memory) return "memory";
	const pending = queued + reserved;
	const taken = recent.length + pending;
	if (running.length === 0 && taken === 0) return null;
	if (load + taken >= limits.load) return queued > 0 ? "queue" : "load";
	// Agents spawn arbitrary builds, so the reserved work and the arrival each claim one command's memory.
	const pendingMemory = waiting.reduce((sum, caller) => sum + reserveOf(limits, caller), reserved * limits.memory);
	return memory - recentMemory - pendingMemory >= limits.memory ? null : queued > 0 ? "queue" : "memory";
}

/** How `admit` waits for one caller. */
export interface AdmitOptions {
	/** Told each time the caller waits, with what holds it. */
	waiting?: (reason: Waiting) => void;
	/** Go ahead of the queue and wait only for memory (see `admit`). */
	priority?: boolean;
	/** The memory the command claims until its scope reports what it holds; one command's memory when omitted. */
	reserve?: number;
}

/**
 * Wait until the host has room for a command, then record its admission. The
 * load and available memory lag new work, so each admission from the last
 * `host.recent` counts as one more unit of load, and each one from the last PEAK_MS
 * still running as its reservation taken from available memory:
 *
 * 1. While load and memory have room even counting those, admit at once.
 * 2. While only the raw load and memory have room, admit one command at a
 *    time, SETTLE_MS after the previous admission.
 * 3. Otherwise wait.
 *
 * The load limit applies only while an admitted command still runs. Without
 * one, the load is work the gate cannot wait out, as on a freshly booted macOS
 * runner, so the raw load counts as having room.
 *
 * Until the host's load can be measured (see `Host.load`), a caller waits
 * CPU_SAMPLE_MS for it.
 *
 * A running command's load can lull, as between a build's phases, while it will
 * soon take the whole host again. So where gates measure their commands (see
 * `measure`), the load counts as at least the CPUs those commands kept busy at
 * their busiest in the last minute, capped on Linux at the most the host kept
 * busy then (see `busiest`), and nothing is admitted while that reaches the
 * load limit; on Linux that cap never exceeds the CPU count, so the floor only
 * shrinks the headroom under twice the CPUs. Likewise its memory can lull, so available memory counts
 * less what each running command's peak adds beyond what it holds now, and a
 * measured recent admission reserves that, or its reservation if more, rather
 * than its reservation on top of it.
 *
 * Each caller needs room for its own `reserve`, the memory its command recently
 * peaked at (see gate-peaks.ts), or one command's memory without one, and records
 * it with its place and admission so other callers count it too.
 *
 * Callers are admitted first come, first served: each records its place in the
 * queue when it starts waiting, and counts every caller queued ahead of it as
 * one more recent admission with its reservation, so it starts before them only
 * while the host has room for them all. Only the head of the queue waits out the spacing. A place
 * lasts until its caller is admitted, cancelled, or its gate ends; one whose
 * gate's start time is unknown, as on Windows, could pass for a reused process
 * ID, so its caller refreshes it, and it frees `host.recent` after the last refresh.
 * A `priority` caller goes ahead of the queue and waits only for memory, never
 * for load, whether or not another gated command runs. Its admissions still
 * count against every other caller's headroom, so it goes first while the host
 * is loaded. It is for work whose own runner bounds it, such as a check that
 * lands PRs.
 *
 * Each caller decides against the newest ledger and publishes atomically, so
 * concurrent callers never exceed the rule and one always wins while it has
 * room. There is no admission timeout. Resolves with the admission's id and what it waited on.
 */
export async function admit(
	limits: Limits,
	host: Host,
	signal: AbortSignal,
	{ waiting, priority = false, reserve = limits.memory }: AdmitOptions = {},
): Promise<{ id: string; waited: Waited }> {
	const id = randomUUID();
	const waited: Waited = { load: 0, memory: 0 };
	// A place in the queue has an id of its own, so publishing the admission adds a new entry.
	const place = randomUUID();
	// Every admission names its gate's start, so a reused process ID holds no slot. An absent reservation is a whole command's.
	const self = {
		pid: process.pid,
		start: processStart(process.pid),
		...(reserve !== limits.memory && { reserve }),
	};

	/** One decision against the newest ledger: true once admitted. */
	const turn = async (): Promise<boolean> => {
		const ledger = host.ledger();
		// Sampled after the read, so only a backward clock step dates an admission in the future.
		const now = host.now();
		const live = new Set(ledger.admissions.filter((admission) => host.running(admission)));
		const kept = ledger.admissions.filter((admission) =>
			admission.queued
				? // A place whose gate cannot be told from a reused process ID lasts only while refreshed.
					admission.id === place ||
					(live.has(admission) && (admission.start !== undefined || admission.at > now - host.recent))
				: // A running admission stays in the ledger past its recent window, so later callers still see its slot.
					admission.at > now - host.recent || live.has(admission),
		);
		const admissions = kept.filter((admission) => !admission.queued);
		const running = new Set(admissions.filter((admission) => live.has(admission)));
		const recent = admissions.filter((admission) => admission.at > now - host.recent);
		if (kept.some((admission) => admission.at > now)) {
			// Date those now, so they still count and space admissions but expire `host.recent` after
			// the step. A forward step can only expire admissions up to that early.
			host.publish(
				ledger,
				kept.map((admission) => ({ ...admission, at: Math.min(admission.at, now) })),
			);
			return false;
		}
		const position = kept.findIndex((admission) => admission.id === place);
		const mine = kept[position];
		if (!priority && (mine === undefined || (mine.start === undefined && mine.at <= now - host.recent / 2))) {
			// Take a place at the back, or refresh one that would otherwise expire where it stands.
			const entry = { id: place, at: now, ...self, queued: true };
			host.publish(
				ledger,
				mine ? kept.map((admission) => (admission === mine ? entry : admission)) : [...kept, entry],
			);
			return false;
		}
		const queuedAhead = kept.slice(0, Math.max(position, 0)).filter((admission) => admission.queued);
		const ahead = queuedAhead.length;
		const aheadMemory = queuedAhead.reduce((sum, admission) => sum + reserveOf(limits, admission), 0);
		// An admission takes the place of this caller's entry in the queue.
		const admitted = (at: number) =>
			host.publish(ledger, [...kept.filter((admission) => admission.id !== place), { id, at, ...self }]);
		// Priority ignores load, whether or not a gated command runs; memory still applies.
		const measured = priority ? 0 : host.load();
		if (measured === undefined) {
			await host.sleep(CPU_SAMPLE_MS, signal);
			return false;
		}
		const used = priority ? 0 : busiest(host, running);
		// The load counts as at least the CPUs the running commands kept busy, and without one as having room.
		const load = running.size > 0 ? Math.max(measured, used) : Math.min(measured, limits.load);
		const { memory, reserved } = standing(limits, host, [...running]);
		// Every caller queued ahead takes a slot before this one, so it starts first only while
		// the host has room for them all.
		const taken = recent.length + ahead;
		const cpuRoom = load + taken < limits.load;
		const memoryRoom = memory - reserved - aheadMemory >= reserve;
		// What holds this caller: a resource with no room, or none for those ahead; the spacing alone holds neither.
		const cpuShort = load > limits.load || used >= limits.load || (ahead > 0 && !cpuRoom);
		const memoryShort = memory < reserve || (ahead > 0 && !memoryRoom);
		let wait = SETTLE_MS;
		if (load > limits.load || used >= limits.load) waiting?.("load");
		else if (memory < reserve) waiting?.("memory");
		else {
			const headroom = cpuRoom && memoryRoom;
			if (!headroom && ahead > 0) waiting?.("queue");
			else {
				const last = Math.max(-Infinity, ...recent.map((admission) => admission.at));
				wait = headroom ? 0 : last + SETTLE_MS - now;
				if (wait <= 0) {
					// A caller descheduled since sampling would record a stale time, which lets the
					// next one skip its spacing; decide again once the stall reaches that interval.
					const at = host.now();
					return at - now < SETTLE_MS && admitted(at);
				}
			}
		}
		await host.sleep(wait, signal);
		// A clock stepped backward measures no wait.
		const slept = Math.max(0, host.now() - now);
		if (cpuShort) waited.load += slept;
		if (memoryShort) waited.memory += slept;
		return false;
	};

	try {
		for (;;) {
			signal.throwIfAborted();
			if (await turn()) return { id, waited };
		}
	} finally {
		// A cancelled caller leaves the queue at once, rather than once its gate ends.
		for (let ledger = host.ledger(); ledger.admissions.some((admission) => admission.id === place);) {
			if (
				host.publish(
					ledger,
					ledger.admissions.filter((admission) => admission.id !== place),
				)
			)
				break;
			ledger = host.ledger();
		}
	}
}

/**
 * Until `signal` aborts, sample the CPU use and memory of the admitted command in its scope's cgroup,
 * which `group` returns once the command entered it, every SETTLE_MS, keep its admission's `cores` at the most CPUs it kept busy over one
 * sample in the last PEAK_MS, rounded, and `memory` at the most bytes it held at a sample,
 * rounded up to MEMORY_STEP, and
 * record the scope's cgroup, from which other callers read what it holds now, so they count it at
 * its busiest rather than at a lull.
 */
export async function measure(
	host: Host,
	admission: { id: string; group: () => string | undefined },
	signal: AbortSignal,
) {
	const samples: { at: number; cores: number }[] = [];
	// The command's scope starts with no CPU use, so a burst before the first sample still counts.
	let previous = { at: host.now(), usage: 0 };
	let group: string | undefined;
	let memory: number | undefined;
	for (;;) {
		try {
			await host.sleep(SETTLE_MS, signal);
		} catch (error) {
			if (signal.aborted) return;
			throw error;
		}
		// Sample the host's CPUs too, so a gate arriving while this command runs measures them at once.
		host.load();
		const scope = admission.group();
		const usage = scope === undefined ? undefined : host.usage(scope);
		const at = host.now();
		if (usage !== undefined) {
			// A clock stepped backward yields no rate for its interval.
			if (at > previous.at) samples.push({ at, cores: (usage - previous.usage) / ((at - previous.at) * 1000) });
			previous = { at, usage };
		}
		while (samples.length > 0 && samples[0].at <= at - PEAK_MS) samples.shift();
		const cores = Math.round(Math.max(0, ...samples.map((sample) => sample.cores)));
		// Other gates read the scope's memory live from its cgroup, once it exists.
		if (scope !== undefined && host.accountsMemory()) group ??= scope;
		const held = group === undefined ? undefined : host.held(group);
		if (held !== undefined) memory = Math.max(memory ?? 0, Math.ceil(held / MEMORY_STEP) * MEMORY_STEP);
		const measured = { cores, ...(group !== undefined && { group }), ...(memory !== undefined && { memory }) };
		for (let ledger = host.ledger(); ; ledger = host.ledger()) {
			const mine = ledger.admissions.find(({ id }) => id === admission.id);
			// Gates sharing a ledger share a PID namespace, so none drops a live gate's admission.
			if (mine === undefined) throw new Error(`admission ${admission.id} left the ledger while its command ran`);
			if ((mine.cores ?? 0) === cores && mine.group === group && mine.memory === memory) break;
			const updated = ledger.admissions.map((other) => (other === mine ? { ...mine, ...measured } : other));
			if (host.publish(ledger, updated)) break;
		}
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
	return { child, exit };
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
		const { child, exit } =
			report && !ipc && process.platform !== "win32"
				? measuredChild(command, env, report)
				: plainChild(command, env, ipc ? report : undefined);
		const stop = () => {
			if (forwards(cancel.signal, held)) child.kill(requested(cancel.signal));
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
	return { child, exit };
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
function background(unit: string, enclosing: string | null): Measuring {
	let used: number | null = null;
	let peak: number | null = null;
	let held: number | null = null;
	let entered: string | undefined;
	const run: Owner = async (command, env, cancel, report) => {
		peak = held = null;
		entered = undefined;
		let sampler: ReturnType<typeof setInterval> | undefined;
		let failed = false;
		const sample = (group: string) => {
			if (failed) return;
			try {
				const now = cgroupHeld(group);
				if (now !== undefined) held = Math.max(held ?? 0, now);
			} catch (error) {
				// The reading only informs the host-runs log, so it never changes how the run ends.
				failed = true;
				process.stderr.write(`quest gate: cannot sample the command's memory: ${message(error)}\n`);
			}
		};
		try {
			const { status, cpu } = await measuredRun(unit, process.cwd(), command, {
				env: { ...env, [GROUP]: undefined },
				cancel,
				within: enclosing,
				slice: BACKGROUND_SLICE,
				entered: (group) => {
					entered = group;
					// Sampled only for the host-runs log. Not on entry, which would read the launcher's shell.
					if (report) sampler = setInterval(() => sample(group), WORKING_SET_MS);
				},
				resources: (group) => {
					// Stop before the drain, whose leftover descendants and removed cgroup are not the command's.
					clearInterval(sampler);
					const metrics = cgroupMetrics(group);
					peak = metrics.peakMemBytes ?? null;
					report?.(metrics);
				},
			});
			used = cpu === null ? null : Math.round(cpu / 1000);
			return status;
		} finally {
			clearInterval(sampler);
			if (failed) held = null;
		}
	};
	return Object.assign(run, { cpu: () => used, peak: () => peak, workingSet: () => held, group: () => entered });
}

/** How often a background scope's working set is sampled for the host-runs log while its command runs. */
const WORKING_SET_MS = 500;

/**
 * An owner that also reports the CPU milliseconds its last run used, the most memory its scope held, file cache
 * included (the kernel's `memory.peak`), and, when it reported metrics, the most working set (see `cgroupHeld`) a
 * WORKING_SET_MS sample saw; each null when it could not read them. `group` is the cgroup its current run's command
 * entered, as the scope's handshake reported it, so no one asks systemd for it.
 */
export type Measuring = Owner & {
	cpu(): number | null;
	peak(): number | null;
	workingSet(): number | null;
	group(): string | undefined;
};

/** Run the command in background scope `unit`, a new name, outside any Quest scope (see `background`). */
export const scope = (unit: string): Measuring => background(unit, null);

/** Run the command in background scope `unit`, a new name, bound to the Quest scope `enclosing` (see `background`). */
export const bound = (unit: string, enclosing: string): Measuring => background(unit, enclosing);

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
 * user manager use process groups. Windows uses nested Job Objects.
 */
export function owner(
	env = process.env,
	cgroup = "/proc/self/cgroup",
	explicit = false,
): { run: Owner | Measuring; unit?: string } {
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
	if (enclosing) return { run: bound(unit, enclosing.unit), unit };
	if (env[ADMITTED] === "1") return { run: explicit ? group : env[GROUP] === "1" ? inside : direct };
	if (process.platform !== "linux") return { run: group };
	try {
		systemdScopes.check();
		return { run: scope(unit), unit };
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
	load: "quest gate: waiting for CPU load to fall",
	memory: "quest gate: waiting for free memory",
	queue: "quest gate: waiting for commands queued earlier to start",
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** How `gate` admits its command. */
export interface GateOptions {
	/** The admission ledger and host measures; this user's on this host when omitted. */
	host?: Host;
	/** An internal file for per-unit metrics from an opted-in gate. */
	metricsOut?: string;
	/** Command budget in milliseconds, starting once it is admitted. */
	timeout?: number;
	/** The commands' recent memory peaks; this user's when omitted. */
	peaks?: Peaks;
}

/** What one gate observed of its run, for its logs. */
interface Observed {
	/** Wall-clock milliseconds when the command was admitted. */
	admitted?: number;
	/** The CPU milliseconds the command used, where its owner measured them. */
	cpu?: number | null;
	waitReason?: Waiting;
	/** What its admission waited on. */
	waited?: Waited;
	resources?: Partial<CommandMetrics>;
	/** The most working set a sample of the command's scope saw, where its owner sampled one. */
	workingSet?: number | null;
}

/**
 * Run from the CLI. A failure to measure the command is fatal even when the command succeeded,
 * since every other gate on the host relies on that accounting; a cancelled command still
 * reports its cancellation.
 */
export async function gate(command: string[], options: GateOptions = {}): Promise<number> {
	const outermost = process.env[ADMITTED] !== "1";
	const started = Date.now();
	const output = process.platform === "win32" ? undefined : options.metricsOut;
	const consent = outermost || output !== undefined ? hostMetricsConsent() : undefined;
	const metricsOut = consent ? output : undefined;
	if (metricsOut !== undefined && !isAbsolute(metricsOut)) throw new Error("--metrics-out must be an absolute path");
	const waits = outermost && envSessions().length > 0;
	// Read now: the command may remove its own directory.
	const directory = waits ? process.cwd() : "";
	let source: ReturnType<typeof gateSource> | undefined;
	if (outermost && consent) {
		try {
			source = gateSource(command, directory || process.cwd(), process.env);
		} catch (error) {
			warnHostMetrics(error);
		}
	}
	const cancel = interrupts();
	const observed: Observed = {};
	const collect = source !== undefined || metricsOut !== undefined;
	try {
		let status: number;
		let failure: unknown;
		try {
			const lifetime = gateLifetime(cancel);
			try {
				status = await gated(command, options, outermost, cancel, observed, collect, lifetime.start);
			} finally {
				lifetime.close();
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
						command: source?.command ?? argvName(command, runs(process.env, directory)),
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
									start,
									admitted,
									end: ended,
									waitReason: observed.waitReason ?? null,
									exit: status,
									cancelled: cancel.signal.aborted,
									...commandMetrics(resources),
									peakWorkingSetBytes: observed.workingSet ?? null,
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
): Promise<number> {
	const { run, unit } = owner(process.env, undefined, options.timeout !== undefined);
	let admitted: { host: Host; id: string } | undefined;
	// Read now: the command may remove its own directory.
	const cwd = process.cwd();
	// Only a scope measures the peak a later run of the command reserves.
	const peaks = outermost && "peak" in run ? (options.peaks ?? filePeaks()) : undefined;
	const work: Work = { command, cwd, units: process.env.QUEST_UNITS };
	// A nested invocation executes inside the already admitted command.
	if (outermost) {
		const shown = new Set<Waiting>();
		try {
			const notice = (reason: Waiting) => {
				if (collect) observed.waitReason ??= reason;
				if (shown.has(reason)) return;
				shown.add(reason);
				process.stderr.write(`${notices[reason]}\n`);
			};
			const user = sliceUser(unit);
			const host = options.host ?? fileHost(claimDirectory(), Date.now, user);
			const memory = usableMemory(user);
			const limits = hostLimits(undefined, memory);
			const { id, waited } = await admit(limits, host, cancel.signal, {
				waiting: notice,
				priority: process.env[PRIORITY] === "1",
				reserve: reservation(limits.memory, memory, peaks && advisory(() => peaks.read(work))),
			});
			admitted = { host, id };
			observed.admitted = Date.now();
			observed.waited = waited;
		} catch (error) {
			if (cancel.signal.aborted) return cancelled(cancel.signal);
			throw error;
		}
	}
	startDeadline(options.timeout ?? (outermost ? DEFAULT_TIMEOUT : undefined));
	if (cancel.signal.aborted) return cancelled(cancel.signal);
	const stop = new AbortController();
	// Held as a value until the command ends, so a failure never goes unhandled meanwhile.
	const measuring =
		admitted !== undefined && "group" in run
			? measure(admitted.host, { id: admitted.id, group: run.group }, stop.signal).then(
					() => undefined,
					(error: unknown) => ({ error }),
				)
			: undefined;
	const env: NodeJS.ProcessEnv = { ...process.env, [ADMITTED]: "1" };
	// mbx otherwise takes its configured priority, which agents' hosts may lower.
	if (process.env[PRIORITY] === "1") env.MBX_SCHEDULER_PRIORITY ??= "normal";
	let result: number;
	try {
		result = await run(
			command,
			env,
			cancel,
			collect
				? (metrics) => {
						observed.resources = metrics;
					}
				: undefined,
		);
	} finally {
		stop.abort();
		if ("cpu" in run) {
			observed.cpu = run.cpu();
			observed.workingSet = run.workingSet();
		}
	}
	const failed = await measuring;
	if (cancel.signal.aborted) return cancel.signal.reason === EXPIRED ? 124 : cancelled(cancel.signal);
	if (failed) throw failed.error;
	// A cancelled or failed run may have stopped short of its peak, so only a success teaches the next one.
	const peak = "peak" in run ? run.peak() : null;
	if (peaks !== undefined && peak !== null && result === 0) advisory(() => peaks.record(work, peak));
	return result;
}

/** What the peak cache's `use` returns, or undefined after warning where the cache fails, as on a full disk. */
function advisory<T>(use: () => T): T | undefined {
	try {
		return use();
	} catch (error) {
		process.stderr.write(`quest gate: peak cache: ${message(error)}\n`);
		return undefined;
	}
}
