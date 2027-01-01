// Owning a command's descendants: a gated command runs as the leader of its own session, in a systemd user scope where
// one is available, and everything it started is stopped once it ends.
import {
	type ChildProcess,
	type ExecFileSyncOptionsWithStringEncoding,
	execFileSync,
	type SpawnOptions,
	spawn,
} from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	accessSync,
	closeSync,
	existsSync,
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
import { type Cancellation, follow, processes, requested, signalGroup } from "./interrupt";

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

export function currentOwner(): Owner {
	return { host: hostname(), pid: process.pid, start: startTime(process.pid) };
}

/** False only when the owner provably exited; another host's process is assumed to live. */
export function alive(owner: Owner): boolean {
	if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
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

/** How often a cancelled run checks whether the processes it signalled are gone. */
const DRAIN_MS = 50;

/** The gate allows the same ten seconds to confirm teardown of a scope or a macOS process group. */
const STOP_TIMEOUT = 10_000;

/** How often a running systemd scope is sampled for its cgroup resource counters. */
const CGROUP_POLL_MS = 1_000;

/** How long a scope may be discovered at the drain interval before a missing scope backs off. */
const CGROUP_DISCOVERY_MS = 1_000;

/** How often the memory it holds is reported, for the gates that wait beside it. */
const USAGE_MS = 5_000;

/** Signal a process group, if it still runs. One this user may not signal, such as sudo's, only warns. */
function send(group: number, name: NodeJS.Signals): void {
	try {
		signalGroup(group, name);
	} catch (error) {
		process.stderr.write(`quest: cannot signal process group ${group}: ${(error as Error).message}\n`);
	}
}

/**
 * Every running process of the session `leader` started: its own group, and on Linux those a job-control shell gave its
 * jobs. The session a nested gate gives its command is not among them.
 */
const session = (leader: number, all = processes()) =>
	all.filter((each) => each.group === leader || each.session === leader);

/**
 * SIGKILL the session `leader` started and the group of every process its members started, such as a nested gate's
 * command. A process whose parents already exited is no longer linked to them; only a systemd scope holds it.
 */
export function reap(leader: number, groups = new Set<number>()): void {
	const all = processes();
	const found = session(leader, all);
	const held = new Set(found);
	// The array grows as it is walked.
	for (const { pid } of found)
		for (const child of all) {
			if (child.parent !== pid || held.has(child)) continue;
			held.add(child);
			found.push(child);
		}
	// A ps snapshot can miss a fork. Always target the command's own group, even after its leader exits.
	for (const group of new Set([leader, ...found.map(({ group }) => group)])) {
		groups.add(group);
		send(group, "SIGKILL");
	}
}

/**
 * A fork can race the group signal. Probe the known groups directly, even if their parents have
 * exited and ps can no longer link them. Retire each empty group before its ID can be reused.
 */
async function drain(groups: Set<number>): Promise<void> {
	const deadline = performance.now() + STOP_TIMEOUT;
	for (;;) {
		// Linux kill(-pgid, 0) counts zombies. On macOS a ps snapshot can miss a live fork,
		// so trust the kernel's group probe there, including its exiting-group EPERM handling.
		const live = process.platform === "linux" ? processes() : undefined;
		for (const group of groups) {
			if (live && !live.some((member) => member.group === group)) {
				groups.delete(group);
				continue;
			}
			try {
				if (!signalGroup(group, 0) || !signalGroup(group, "SIGKILL")) groups.delete(group);
			} catch (error) {
				throw new Error(`cannot confirm that process group ${group} stopped: ${(error as Error).message}`);
			}
		}
		if (!groups.size) return;
		if (performance.now() >= deadline) throw new Error(`process groups still running after SIGKILL: ${[...groups]}`);
		await sleep(DRAIN_MS);
	}
}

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
		return join(root, "background.slice");
	} catch {
		return undefined;
	}
}

/** Gives the gates a command runs the file its Windows job reports its peak to, which a nested one claims. */
const PEAK = "QUEST_GATE_PEAK";

/** Gives the gates a command runs the cgroup directory of the scope that holds it. */
const SCOPE = "QUEST_GATE_SCOPE";

/**
 * The cgroup directory of a new systemd scope to hold one command, or undefined without a user manager. A scope
 * inside another is a sibling cgroup, named after the enclosing one so that `stopScope` finds it.
 */
export function scopeUnit(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const enclosing = env[SCOPE];
	if (enclosing) return `${enclosing.slice(0, -".scope".length)}-${randomBytes(4).toString("hex")}.scope`;
	const slice = backgroundSlice(env);
	return slice && join(slice, `quest-gate-${randomUUID()}.scope`);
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
}

interface CgroupSample {
	cpuUsec?: number;
	peakMemBytes?: number;
}

/** Read one scope's counters, returning no sample when systemd removed it while it was read. */
function cgroupSample(group: string): CgroupSample | undefined {
	const cpuUsec = unlessRemoved(() => parseCpuUsage(readFileSync(join(group, "cpu.stat"), "utf8")));
	const peakMemBytes = unlessRemoved(() => parseMemoryPeak(readFileSync(join(group, "memory.peak"), "utf8")));
	if (cpuUsec === undefined && peakMemBytes === undefined) return undefined;
	return { cpuUsec, peakMemBytes };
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
		const window = 5_000;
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
	private readonly memory = new Map<string, number>();
	private memoryMax = 0;
	private memorySeen = false;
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
			const present = new Set<string>();
			let parentCounters = false;
			for (const name of names) {
				const sample = cgroupSample(join(slice, name));
				if (sample === undefined) continue;
				present.add(name);
				if (name === parent) {
					if (sample.cpuUsec !== undefined) {
						this.parentCpuSeen = true;
						if (!this.nested) this.window.sample(performance.now(), sample.cpuUsec);
					}
					if (sample.peakMemBytes !== undefined) this.parentMemorySeen = true;
					parentCounters = sample.cpuUsec !== undefined || sample.peakMemBytes !== undefined;
				}
				if (sample.cpuUsec !== undefined) this.cpu.set(name, Math.max(this.cpu.get(name) ?? 0, sample.cpuUsec));
				if (sample.peakMemBytes !== undefined) {
					this.memorySeen = true;
					this.memory.set(name, sample.peakMemBytes);
				} else this.memory.delete(name);
			}
			for (const name of this.memory.keys()) if (!present.has(name)) this.memory.delete(name);
			this.memoryMax = Math.max(
				this.memoryMax,
				[...this.memory.values()].reduce((sum, value) => sum + value, 0),
			);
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
		return {
			cpuMs:
				this.parentCpuSeen && this.cpu.size > 0
					? Math.round([...this.cpu.values()].reduce((sum, value) => sum + value, 0) / 1000)
					: null,
			peakCpus: this.nested ? null : this.window.peak,
			peakMemBytes: this.parentMemorySeen && this.memorySeen ? this.memoryMax : null,
			peakRssBytes: this.nested ? null : this.peakRssBytes,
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
export function stopScope(unit: string, timeout = STOP_TIMEOUT): void {
	const deadline = performance.now() + timeout;
	const slice = dirname(unit);
	const nested = `${basename(unit, ".scope")}-`;
	const empty = new Set<string>();
	const stop = (name: string) => {
		const group = join(slice, name);
		for (;;) {
			unlessRemoved(() => kill(group));
			const events = unlessRemoved(() => readFileSync(join(group, "cgroup.events"), "utf8"));
			if (events === undefined || /^populated 0$/m.test(events)) break;
			if (performance.now() >= deadline) throw new Error(`${name} still holds processes`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
		}
		empty.add(name);
	};
	try {
		stop(basename(unit));
		for (;;) {
			// Read even when the scope is gone: a slice that is missing too means a wrong path, not a stopped scope.
			const found = readdirSync(slice).filter((name) => name.startsWith(nested) && !empty.has(name));
			if (found.length === 0) return;
			// Enclosing scopes, whose names are shorter, come first: once empty, one can start no other, so any it
			// started is in this listing or the next.
			for (const name of found.sort((a, b) => a.length - b.length)) stop(name);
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
	const closed = once(child, "close");
	closed.catch(() => {}); // The command's own promise reports why it never started.
	output(child.stdout!, child.stderr!);
	return () => closed;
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
	const child = spawn(file!, args, {
		...placed(placement),
		env: unit ? { ...env, [SCOPE]: unit } : env,
		stdio: outputFile === undefined ? placed(placement).stdio : ["inherit", outputFile, outputFile],
		detached: true,
	});
	const monitor =
		process.platform === "linux" && unit !== undefined && (onUsage !== undefined || onMetrics !== undefined)
			? new CgroupMonitor(unit, onUsage)
			: undefined;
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
	if (pid === undefined) return exit; // It never started.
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
		onMetrics?.(metrics ?? { cpuMs: null, peakCpus: null, peakMemBytes: null, peakRssBytes: null });
		try {
			if (unit) stopScope(unit);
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
		try {
			if (metrics) peakRssBytes = parseMemoryPeak(readFileSync(metrics, "utf8")) ?? null;
		} catch {
			// The stub may have been killed or unable to query the job.
		}
		onMetrics?.({ cpuMs: null, peakCpus: null, peakMemBytes: null, peakRssBytes });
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
