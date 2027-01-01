// Owning a command's descendants: a gated command runs as the leader of its own session, in a systemd user scope where
// one is available, and everything it started is stopped once it ends.
import { dlopen, ptr } from "bun:ffi";
import {
	type ChildProcess,
	type ExecFileSyncOptionsWithStringEncoding,
	execFileSync,
	type SpawnOptions,
	spawn,
	spawnSync,
} from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	constants as modes,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { constants, hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stubbed } from "../ci/job";
import { DRAIN_MS, drain, reap, STOP_TIMEOUT, send, session } from "./groups";
import { type Cancellation, follow, requested } from "./interrupt";

/** A process, identified so that a reused PID never looks like its predecessor. */
export interface Owner {
	host: string;
	pid: number;
	/** Linux start time in clock ticks since boot. */
	start?: string;
}

/**
 * Field 22 of /proc/<pid>/stat; the command name in parentheses may hold spaces. Throws once the
 * process is gone: ENOENT, or ESRCH when it exits mid-read.
 */
export function startTime(pid: number): string | undefined {
	if (process.platform !== "linux") return undefined;
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

/** A process creation stamp for infrequent ownership checks. Unlike startTime, this may
 * launch ps or open another process, so it stays out of the gate's per-lease polling loop. */
export function processCreation(pid: number): string | undefined {
	if (process.platform === "linux") return startTime(pid);
	if (process.platform === "darwin") {
		const ps = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			env: { TZ: "UTC", LC_ALL: "C" },
		});
		return (ps.status === 0 && ps.stdout.trim()) || undefined;
	}
	if (process.platform !== "win32") return undefined;
	const kernel = dlopen("kernel32.dll", {
		OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
		GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
	});
	try {
		const handle = kernel.symbols.OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
		if (!handle) return undefined;
		try {
			// Four FILETIMEs, creation first.
			const times = new BigUint64Array(4);
			return kernel.symbols.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))
				? String(times[0])
				: undefined;
		} finally {
			kernel.symbols.CloseHandle(handle);
		}
	} finally {
		kernel.close();
	}
}

export function currentOwner(): Owner {
	return { host: hostname(), pid: process.pid, start: startTime(process.pid) };
}

/** False only when the owner provably exited; another host's process is assumed to live. */
export function alive(owner: Owner, localHost = hostname()): boolean {
	if (owner.host !== localHost || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
	if (owner.start !== undefined && process.platform === "linux") {
		try {
			return startTime(owner.pid) === owner.start;
		} catch (error) {
			if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
			throw error;
		}
	}
	try {
		process.kill(owner.pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** Time for a POSIX command to clean up before automatic cancellation kills it. */
export const CANCEL_GRACE = 2_000;

/** How far past its deadline systemd ends a scope, leaving the gate that owns it to report the deadline first. */
const ORPHAN_GRACE = 60_000;

/** How often a running systemd scope is sampled for its cgroup resource counters. */
const CGROUP_POLL_MS = 1_000;

/** How long a scope may be discovered at the drain interval before a missing scope backs off. */
const CGROUP_DISCOVERY_MS = 1_000;

/** How often the memory it holds is reported, for the gates that wait beside it. */
const USAGE_MS = 5_000;

/** Captured, silent, and bounded, since a broken user bus can hang. */
const SYSTEMD: ExecFileSyncOptionsWithStringEncoding = {
	encoding: "utf8",
	stdio: ["ignore", "pipe", "ignore"],
	timeout: 10_000,
};

/**
 * The cgroup directory of the systemd user manager's `background.slice`, or undefined where no manager can hold a command
 * in a scope there that this process can kill. `--expand-environment` needs systemd 254, and `cgroup.kill` Linux 5.14.
 */
function backgroundSlice(env: NodeJS.ProcessEnv): string | undefined {
	if (process.platform !== "linux") return undefined;
	const options = { ...SYSTEMD, env };
	try {
		const group = execFileSync("systemctl", ["--user", "show", "--property=ControlGroup", "--value"], options).trim();
		if (!(Number(/^systemd (\d+)/.exec(execFileSync("systemd-run", ["--version"], options))?.[1]) >= 254))
			return undefined;
		if (!group.startsWith("/")) return undefined;
		const root = join("/sys/fs/cgroup", group);
		accessSync(join(root, "cgroup.kill"));
		// A sandbox may mount it read-only.
		accessSync(root, modes.W_OK);
		const slice = join(root, "background.slice");
		if (existsSync(slice)) accessSync(slice, modes.W_OK);
		return slice;
	} catch {
		return undefined;
	}
}

/** Gives the gates a command runs the file its Windows job reports its peak to, which a nested one claims. */
const PEAK = "QUEST_GATE_PEAK";

/** Gives the gates a command runs the cgroup directory of the scope that holds it. */
const SCOPE = "QUEST_GATE_SCOPE";
const NESTING = "QUEST_GATE_NESTING";

/**
 * The cgroup directory of a new systemd scope to hold one command, or undefined without a user manager. A scope
 * inside another is a sibling cgroup, named after the enclosing one so that `stopScope` finds it.
 */
export function scopeUnit(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const slice = backgroundSlice(env);
	if (!slice) return undefined;
	const enclosing = env[SCOPE];
	if (!enclosing) return join(slice, `quest-gate-${randomUUID()}.scope`);
	if (dirname(enclosing) !== slice || !enclosing.endsWith(".scope") || !existsSync(enclosing)) return undefined;
	return `${enclosing.slice(0, -".scope".length)}-${randomBytes(4).toString("hex")}.scope`;
}

/** Run `action` on a cgroup, or return undefined once systemd removed it, as it does when the last process exits. */
function unlessRemoved<T>(action: () => T): T | undefined {
	try {
		return action();
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
}

/** Parse the cgroup v2 CPU counter exposed by systemd scopes. */
export function parseCpuUsage(text: string): number | undefined {
	const value = /^usage_usec\s+(\d+)$/m.exec(text)?.[1];
	if (value === undefined) return undefined;
	const usage = Number(value);
	return Number.isSafeInteger(usage) ? usage : undefined;
}

/** Parse the cgroup v2 peak memory counter exposed by systemd scopes. */
export function parseMemoryPeak(text: string): number | undefined {
	const value = text.trim();
	if (!/^\d+$/.test(value)) return undefined;
	const peak = Number(value);
	return Number.isSafeInteger(peak) ? peak : undefined;
}

export interface SuperviseMetrics {
	cpuMs: number | null;
	/** Local admission only. Whole cores sustained by a scope without nested gates. */
	peakCpus: number | null;
	peakMemBytes: number | null;
	/**
	 * Local admission only. On Linux this excludes reclaimable file cache and includes swap. Null when a nested gate ran:
	 * its command may hold a reservation of its own, which one learned from the whole tree would count again.
	 */
	peakRssBytes: number | null;
	/** What `peakCpus` and `peakRssBytes` measure, but of the whole tree, nested gates included. Never learned from. */
	observedPeakCpus: number | null;
	observedPeakRssBytes: number | null;
	/** Whether a nested gate ran, or may have. */
	nestedChildren: boolean;
}

/** What a run reports where nothing measures it. */
export const NO_METRICS: SuperviseMetrics = {
	cpuMs: null,
	peakCpus: null,
	peakMemBytes: null,
	peakRssBytes: null,
	observedPeakCpus: null,
	observedPeakRssBytes: null,
	nestedChildren: false,
};

interface CgroupSample {
	cpuUsec?: number;
	peakMemBytes?: number;
	currentBytes?: number;
}

/** Read one scope's counters, returning no sample when systemd removed it while it was read. */
function cgroupSample(group: string): CgroupSample | undefined {
	const cpuUsec = unlessRemoved(() => parseCpuUsage(readFileSync(join(group, "cpu.stat"), "utf8")));
	const peakMemBytes = unlessRemoved(() => parseMemoryPeak(readFileSync(join(group, "memory.peak"), "utf8")));
	const currentBytes = unlessRemoved(() => parseMemoryPeak(readFileSync(join(group, "memory.current"), "utf8")));
	if (cpuUsec === undefined && peakMemBytes === undefined && currentBytes === undefined) return undefined;
	return { cpuUsec, peakMemBytes, currentBytes };
}

/**
 * The bytes the scope with cgroup directory `unit` and those nested in it hold now, less file cache, which the kernel
 * reclaims first, plus what they have in swap; undefined once `unit` is gone, or where the kernel does not count it.
 */
export function scopeMemory(unit: string, names?: Iterable<string>): number | undefined {
	const held = (group: string) =>
		unlessRemoved(() => {
			const read = (name: string) => readFileSync(join(group, name), "utf8");
			const cache = [...read("memory.stat").matchAll(/^(?:in)?active_file (\d+)$/gm)];
			const resident = Number(read("memory.current")) - cache.reduce((sum, [, bytes]) => sum + Number(bytes), 0);
			return Math.max(0, resident) + (unlessRemoved(() => Number(read("memory.swap.current"))) ?? 0);
		});
	const own = held(unit);
	if (own === undefined) return undefined;
	const slice = dirname(unit);
	const prefix = `${basename(unit, ".scope")}-`;
	const nested = [...(names ?? readdirSync(slice))].filter((name) => name.startsWith(prefix));
	return nested.reduce((sum, name) => sum + (held(join(slice, name)) ?? 0), own);
}

/** The span a CPU peak is averaged over. */
export const CPU_WINDOW_MS = 5_000;

/** Use half of Linux's shortest PSI period to see bursts before its ten-second average catches up.
 * Compare with the latest poll at least five seconds ago, using elapsed time even when a poll ran late. */
export class CpuWindow {
	private readonly samples: { ms: number; usage: number }[];
	peak: number | null = null;

	constructor(started: number) {
		// The supervisor creates a fresh scope for this command.
		this.samples = [{ ms: started, usage: 0 }];
	}

	sample(ms: number, usage: number): void {
		const window = CPU_WINDOW_MS;
		this.samples.push({ ms, usage });
		while (this.samples.length > 1 && this.samples[1]!.ms <= ms - window) this.samples.shift();
		const first = this.samples[0]!;
		const elapsed = ms - first.ms;
		if (elapsed > 2 * window) return;
		// Short builds count too. Pad the initial window with idle time so that a momentary
		// spike doesn't become a full-window reservation.
		const cores = Math.ceil((usage - first.usage) / (Math.max(window, elapsed) * 1000));
		this.peak = Math.max(this.peak ?? 0, cores);
	}
}

/** Poll a systemd scope and nested scope siblings while preserving counters from scopes that exit between polls. */
export class CgroupMonitor {
	private readonly cpu = new Map<string, number>();
	private memoryMax = 0;
	private peakRssBytes: number | null = null;
	/** Whether another gate's scope ever ran inside this one. */
	private nested = false;
	private parentCpuSeen = false;
	private parentMemorySeen = false;
	private timer: ReturnType<typeof setInterval> | undefined;
	private interval = DRAIN_MS;
	private readonly started = performance.now();
	private readonly window = new CpuWindow(this.started);
	private polling = true;

	private reported = -Infinity;
	private directory?: string;

	marker(): string | undefined {
		try {
			this.directory ??= mkdtempSync(join(tmpdir(), "quest-scope-"));
			return this.directory;
		} catch {
			this.nested = true; // Cannot rule out a short-lived nested gate. Do not learn.
			return undefined;
		}
	}

	constructor(
		private readonly unit: string,
		private readonly onUsage?: (bytes: number) => void,
	) {}

	private poll(): void {
		if (!this.polling) return;
		try {
			const slice = dirname(this.unit);
			const parent = basename(this.unit);
			const prefix = `${basename(this.unit, ".scope")}-`;
			if (!existsSync(this.unit)) {
				if (performance.now() - this.started >= CGROUP_DISCOVERY_MS) this.interval = CGROUP_POLL_MS;
				return;
			}
			const names = new Set([parent]);
			for (const name of readdirSync(slice)) if (name.startsWith(prefix)) names.add(name);
			this.nested ||= names.size > 1;
			let simultaneous = 0;
			let parentCounters = false;
			for (const name of names) {
				const sample = cgroupSample(join(slice, name));
				if (sample === undefined) continue;
				simultaneous += sample.currentBytes ?? 0;
				if (name === parent) {
					if (sample.cpuUsec !== undefined) this.parentCpuSeen = true;
					if (sample.peakMemBytes !== undefined) this.parentMemorySeen = true;
					parentCounters = sample.cpuUsec !== undefined || sample.peakMemBytes !== undefined;
				}
				if (sample.cpuUsec !== undefined) this.cpu.set(name, Math.max(this.cpu.get(name) ?? 0, sample.cpuUsec));
				// Single-scope peaks are lower bounds. Only simultaneous samples can be added.
				this.memoryMax = Math.max(this.memoryMax, sample.peakMemBytes ?? 0);
			}
			this.memoryMax = Math.max(this.memoryMax, simultaneous);
			if (this.parentCpuSeen) this.window.sample(performance.now(), this.cpuUsec());
			if (parentCounters) this.interval = CGROUP_POLL_MS;
			else if (performance.now() - this.started >= CGROUP_DISCOVERY_MS) {
				this.polling = false;
				if (this.timer !== undefined) clearInterval(this.timer);
				this.timer = undefined;
			}
			// The same names decide both what is summed and whether it counts, so no nested scope's memory slips in.
			const bytes = scopeMemory(this.unit, names);
			if (bytes === undefined || !Number.isSafeInteger(bytes)) return;
			this.peakRssBytes = Math.max(this.peakRssBytes ?? 0, bytes);
			if (this.onUsage && performance.now() - this.reported >= USAGE_MS) {
				this.reported = performance.now();
				this.onUsage(bytes);
			}
		} catch {
			// Telemetry is best effort. A transient read failure must never change a gate's outcome.
			return;
		}
	}

	/** The CPU time of every scope seen so far, which never falls as they exit. */
	private cpuUsec(): number {
		return [...this.cpu.values()].reduce((sum, value) => sum + value, 0);
	}

	private schedule(): void {
		if (this.timer !== undefined) clearInterval(this.timer);
		if (!this.polling) {
			this.timer = undefined;
			return;
		}
		const interval = this.interval;
		this.timer = setInterval(() => {
			this.poll();
			if (this.polling && this.timer !== undefined && this.interval !== interval) this.schedule();
		}, this.interval);
	}

	start(): void {
		this.poll();
		this.schedule();
	}

	finish(): SuperviseMetrics {
		if (this.timer !== undefined) clearInterval(this.timer);
		this.timer = undefined;
		this.poll();
		this.polling = false;
		if (this.directory) {
			try {
				this.nested ||= readdirSync(this.directory).includes("nested");
				rmSync(this.directory, { recursive: true, force: true });
			} catch {
				this.nested = true;
			}
			this.directory = undefined;
		}
		return {
			cpuMs: this.parentCpuSeen ? Math.round(this.cpuUsec() / 1000) : null,
			peakCpus: this.nested ? null : this.window.peak,
			peakMemBytes: this.parentMemorySeen ? this.memoryMax : null,
			peakRssBytes: this.nested ? null : this.peakRssBytes,
			observedPeakCpus: this.window.peak,
			observedPeakRssBytes: this.peakRssBytes,
			nestedChildren: this.nested,
		};
	}
}

/** SIGKILL every process in cgroup `group`. */
function kill(group: string): void {
	// Not created when missing: systemd removes a cgroup's files before its directory, where creating one fails with EACCES.
	const file = openSync(join(group, "cgroup.kill"), modes.O_WRONLY);
	try {
		writeSync(file, "1");
	} finally {
		closeSync(file);
	}
}

/**
 * SIGKILL whatever the scope with cgroup directory `unit` and those nested in it still hold, returning once all are
 * empty. It asks the kernel, not the user bus, which may be too busy to answer. Throws when it cannot confirm that.
 */
export async function stopScope(unit: string, timeout = STOP_TIMEOUT): Promise<void> {
	const deadline = performance.now() + timeout;
	const slice = dirname(unit);
	const nested = `${basename(unit, ".scope")}-`;
	const empty = new Set<string>();
	const stop = async (name: string) => {
		const group = join(slice, name);
		for (;;) {
			unlessRemoved(() => kill(group));
			const events = unlessRemoved(() => readFileSync(join(group, "cgroup.events"), "utf8"));
			if (events === undefined || /^populated 0$/m.test(events)) break;
			if (performance.now() >= deadline) throw new Error(`${name} still holds processes`);
			await sleep(10);
		}
		empty.add(name);
	};
	try {
		await stop(basename(unit));
		for (;;) {
			// Read even when the scope is gone: a slice that is missing too means a wrong path, not a stopped scope.
			const found = readdirSync(slice).filter((name) => name.startsWith(nested) && !empty.has(name));
			if (found.length === 0) return;
			// Enclosing scopes, whose names are shorter, come first: once empty, one can start no other, so any it
			// started is in this listing or the next.
			for (const name of found.sort((a, b) => a.length - b.length)) await stop(name);
		}
	} catch (error) {
		throw new Error(`cannot confirm that ${unit} stopped: ${(error as Error).message}`);
	}
}

/** Where a command runs and its output goes. */
export interface Placement {
	/** Its working directory; this process's when omitted. */
	cwd?: string;
	/** Reads its output, with no input; it inherits this process's streams when omitted. */
	output?(stdout: NodeJS.ReadableStream, stderr: NodeJS.ReadableStream): void;
}

/** How to spawn a command there. */
const placed = ({ cwd, output }: Placement): SpawnOptions => ({
	cwd,
	stdio: output ? ["ignore", "pipe", "pipe"] : "inherit",
});

/** Hand a spawned command's output to its reader, returning the wait for the rest of it once the command has stopped. */
function reading(child: ChildProcess, { output }: Placement): () => Promise<unknown> {
	if (!output) return async () => {};
	let finish: () => void;
	const closed = new Promise<void>((resolve) => {
		finish = resolve;
		child.once("close", resolve);
	});
	output(child.stdout!, child.stderr!);
	return async () => {
		// A daemon that left our session can hold both pipes forever. Give buffered output the
		// same grace as cancelled commands, then relinquish our ends even if close never fires.
		const timer = setTimeout(() => {
			child.stdout?.destroy();
			child.stderr?.destroy();
			finish();
		}, CANCEL_GRACE);
		await closed;
		clearTimeout(timer);
	};
}

/** How `supervise` runs a command. */
export interface SuperviseOptions extends Placement {
	/** Whether an enclosing gate already runs the command at its priority. */
	nested?: boolean;
	/** The cgroup directory of the systemd scope to hold the command in, from `scopeUnit`. */
	unit?: string;
	/** The caller's deadline in milliseconds, past which systemd ends the scope even if this process was killed. */
	timeout?: number;
	/** An open file that takes the command's stdout and stderr instead of the caller's. */
	outputFile?: number;
	/** How many milliseconds what outlives a Ctrl-C has to finish. */
	grace?: number;
	/** Variables only the command gets, not what launches it. Windows only: elsewhere, `env` sets them in the command. */
	childEnv?: Record<string, string>;
	/** Receives, every few seconds while the command runs, the bytes its Linux cgroup and those nested in it hold. */
	onUsage?(bytes: number): void;
	/** Receives tree-wide counters after the command exits, with null for unavailable measurements. */
	onMetrics?(metrics: SuperviseMetrics): void;
}

/**
 * Run a command and resolve with its exit status once everything it started has stopped and its output was read.
 *
 * On POSIX the command leads a session of its own, so a terminal's signals reach only Quest, which delivers each
 * exactly once, to every group of that session: a nested gate in it passes the signal on to its own. After a signal,
 * processes that outlive the command get to finish their cleanup, until a second signal kills them; a Ctrl-C
 * bounds that by `grace`, since a shell's `&` jobs ignore it.
 *
 * With a `unit`, the command runs in a systemd user scope, which holds even descendants that left its session, in
 * `background.slice`, whose low CPU weight keeps the desktop session ahead of gated work. The scope's own `CPUWeight`
 * shares the CPU per scope rather than per thread. A scope started inside another ends with it. Without a
 * user manager, an outermost command runs under `nice` instead.
 */
export async function supervise(
	command: string[],
	env: NodeJS.ProcessEnv,
	cancel: Cancellation,
	{
		nested = false,
		unit,
		timeout,
		outputFile,
		grace = CANCEL_GRACE,
		childEnv,
		onUsage,
		onMetrics,
		...placement
	}: SuperviseOptions = {},
): Promise<number> {
	if (process.platform === "win32") return job(command, env, cancel, placement, outputFile, childEnv, onMetrics);
	if (childEnv !== undefined) throw new Error("childEnv is only for Windows; run the command through env instead");
	const enclosing = env[SCOPE] && basename(env[SCOPE]);
	const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${basename(unit ?? "")}`].concat(
		["--slice=background.slice", "--property=CPUWeight=100", "--property=KillSignal=SIGKILL"],
		enclosing ? [`--property=BindsTo=${enclosing}`, `--property=After=${enclosing}`] : [],
		timeout === undefined ? [] : [`--property=RuntimeMaxSec=${timeout + ORPHAN_GRACE}ms`],
		["--expand-environment=no", "--"],
	);
	// `nice` also exits 127 for a missing command, as a shell does.
	const niceness = unit || nested ? "0" : "10";
	const [file, ...args] = [...(unit ? scope : []), "nice", "-n", niceness, "--", ...command];
	// A nested scope can start and disappear between two polls. Leave an explicit marker
	// before launching it, including when a sandbox cannot create its own scope.
	const monitor =
		process.platform === "linux" && unit !== undefined && (onUsage || onMetrics)
			? new CgroupMonitor(unit, onUsage)
			: undefined;
	const marker = monitor && onMetrics ? monitor.marker() : undefined;
	if (env[NESTING] && enclosing) {
		try {
			mkdirSync(join(env[NESTING], "nested"));
		} catch {
			// Already marked, or the enclosing supervisor's temporary directory is not visible here.
		}
	}
	const child = spawn(file!, args, {
		...placed(placement),
		env: { ...env, [SCOPE]: unit ?? env[SCOPE], [NESTING]: marker },
		stdio: outputFile === undefined ? placed(placement).stdio : ["inherit", outputFile, outputFile],
		detached: true,
	});
	const read = reading(child, placement);
	let ended = "never reported a status";
	const exit = new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			ended = signal ? `was killed by ${signal}` : `exited with status ${code}`;
			resolve(code ?? 128 + constants.signals[signal!]);
		});
	});
	const { pid } = child;
	if (pid === undefined) {
		monitor?.finish();
		return exit; // It never started.
	}
	monitor?.start();
	// Preserve nested groups discovered on a forced kill before their parents exit.
	const groups = new Set<number>();
	const unfollow = follow(
		cancel,
		() => {
			for (const group of new Set([pid, ...session(pid).map(({ group }) => group)]))
				send(group, requested(cancel.signal));
		},
		() => reap(pid, groups),
	);
	let status: number | undefined;
	let failure: unknown;
	let cleanupFailure: unknown;
	try {
		status = await exit;
		const drained = cancel.signal.reason === "SIGINT" ? performance.now() + grace : Infinity;
		while (cancel.signal.aborted && !cancel.kill.aborted && performance.now() < drained) {
			if (session(pid).length === 0) break;
			await sleep(DRAIN_MS, undefined, { signal: cancel.kill }).catch(() => {});
		}
	} catch (error) {
		failure = error;
	} finally {
		unfollow();
		const metrics = monitor?.finish();
		onMetrics?.(metrics ?? NO_METRICS);
		try {
			if (unit) await stopScope(unit);
			else {
				reap(pid, groups);
				await drain(groups);
			}
		} catch (error) {
			// A surviving process may still hold the write ends.
			child.stdout?.destroy();
			child.stderr?.destroy();
			cleanupFailure = new Error(`${(error as Error).message}; the command itself ${ended}`);
		}
		await read();
	}
	if (cleanupFailure !== undefined) throw cleanupFailure;
	if (failure !== undefined) throw failure;
	return status!;
}

/**
 * Run the command under a stub in a Windows Job Object, which stops every descendant once the stub exits (see job.ts).
 * A console's Ctrl-C reaches every process on it, so only Quest's own cancellation, such as a deadline, ends the stub.
 */
export async function job(
	command: string[],
	env: NodeJS.ProcessEnv,
	cancel: Cancellation,
	placement: Placement = {},
	outputFile?: number,
	childEnv?: Record<string, string>,
	onMetrics?: SuperviseOptions["onMetrics"],
): Promise<number> {
	let directory: string | undefined;
	if (onMetrics) {
		try {
			directory = mkdtempSync(join(tmpdir(), "quest-job-"));
		} catch {
			// No writable temp directory. The job still owns the command.
		}
	}
	const metrics = directory && join(directory, "peak");
	try {
		// The enclosing stub only creates its file, so this leaves that job, which also holds this one, unmeasured.
		if (env[PEAK]) writeFileSync(env[PEAK], "nested");
	} catch {
		// The enclosing gate already ended.
	}
	try {
		const inner = metrics ? { ...env, [PEAK]: metrics } : env;
		const status = await runJob(stubbed(command, inner, childEnv, metrics), cancel, placement, outputFile);
		let peakRssBytes: number | null = null;
		let nestedChildren = false;
		try {
			if (metrics) {
				const reported = readFileSync(metrics, "utf8");
				nestedChildren = reported === "nested";
				peakRssBytes = parseMemoryPeak(reported) ?? null;
			}
		} catch {
			// The stub may have been killed or unable to query the job.
		}
		onMetrics?.({ ...NO_METRICS, peakRssBytes, observedPeakRssBytes: peakRssBytes, nestedChildren });
		return status;
	} finally {
		try {
			if (directory) rmSync(directory, { recursive: true, force: true });
		} catch {
			// Profiling never changes the exit status.
		}
	}
}

async function runJob(
	[[file, ...args], stub]: ReturnType<typeof stubbed>,
	cancel: Cancellation,
	placement: Placement,
	outputFile?: number,
): Promise<number> {
	const child = spawn(file!, args, {
		...placed(placement),
		env: stub,
		...(outputFile === undefined ? {} : { stdio: ["inherit", outputFile, outputFile] }),
	});
	const read = reading(child, placement);
	const unfollow = follow(
		cancel,
		() => void (typeof cancel.signal.reason === "string" || child.kill()),
		() => void child.kill("SIGKILL"),
	);
	try {
		const status = await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
		});
		await read();
		return status;
	} finally {
		unfollow();
	}
}
