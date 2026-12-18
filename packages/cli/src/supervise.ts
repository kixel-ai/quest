// Linux process ownership for gated commands and CI runs. Each systemd user scope gets a unique name.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	constants as fs,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	watch,
	writeSync,
} from "node:fs";
import { constants, hostname } from "node:os";
// Cgroup paths are POSIX paths, also in the tests that parse them on Windows.
import { join } from "node:path/posix";
import type { Readable, Writable } from "node:stream";
import type { CommandMetrics } from "@kixel-ai/quest-core/core";
import { CANCEL_GRACE } from "./gate-lifetime";
import {
	type Cancellation,
	cancelled,
	follow,
	foregroundStat,
	forwards,
	GROUP,
	interrupts,
	received,
	requested,
	statProcess,
} from "./interrupt";
import { withPeak } from "./job";

const NESTED_GATE = "quest-gate-";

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

/** How a scope runs its command. */
export interface RunOptions {
	/** The command's environment; Quest's own when omitted. */
	env?: NodeJS.ProcessEnv;
	/**
	 * Asking stops a command that has not started, and otherwise delivers the requested signal to
	 * every process in the scope unless it already reached them (see `forwards`), so each one's own
	 * handling of it runs; killing stops the whole scope. Without it, the run follows Quest's own
	 * signals (see `interrupts`).
	 */
	cancel?: Cancellation;
	/** Read only stderr while the command inherits stdin and stdout. */
	stderr?(stream: Readable): void;
	/**
	 * The Quest scope the supervisor runs in, which the run's own scope moves the command out of:
	 * the one around this process when omitted, and none when null. The run binds its scope to it,
	 * so the enclosing owner's kill stops this scope too, and leaves a repeated signal's kill to that
	 * owner, since it may be a copy of the one that owner delivered, as Just forwards SIGTERM.
	 */
	within?: string | null;
	/** The slice the scope runs in; the user manager's default, `app.slice`, when omitted. */
	slice?: string;
	/** Reads the CPU microseconds a measured run's cgroup used; `cgroupUsage` when omitted. */
	usage?(group: string): number | null;
	/** Told the cgroup once a measured command runs in it, so it can be sampled while the command runs. */
	entered?(group: string): void;
	/** Sample additional opted-in resources before the cgroup is released. */
	resources?(group: string, peakMemBytes?: number): void;
}

/**
 * How long a run waits for its scope to start. A healthy user manager, even one busy reloading,
 * starts one in well under this; past it, the manager is stuck and would leave the run waiting silently.
 */
export const START_LIMIT = 60_000;

const UNSUPPORTED =
	"Quest scopes require Linux 5.14 or later with a systemd user manager (systemd 254 or later) and unified cgroup v2";

/**
 * The shell proves it runs in the scope's own v2 cgroup, then waits for the supervisor before it
 * executes the command. A supervisor that died never acknowledges, so the command never starts.
 */
const handshake = (peak = false) =>
	"IFS=: read -r hierarchy controllers path </proc/self/cgroup || exit 125; " +
	'[ "$hierarchy:$controllers" = 0: ] || exit 125; ' +
	HOLD +
	'printf "%s\\n" "$path" >&3; ' +
	"read -r admitted <&4 || exit 125; " +
	`exec ${peak ? "" : "3>&- "}4<&- 5<&-; exec "$@"`;

/**
 * Keeps the scope's cgroup until the supervisor has read what it used: systemd removes an empty scope's cgroup as
 * the command exits, sometimes before the supervisor sees the exit. A process that reads descriptor 5 until the
 * supervisor closes it, or dies, stays in the cgroup; double-forked, it is no child the command could wait for.
 */
const HOLD = "( (trap '' HUP INT TERM; read -r _ <&5) 3>&- 4<&- </dev/null >/dev/null 2>&1 & ); ";

function populated(group: string): boolean {
	try {
		return /^populated 1$/m.test(readFileSync(join(group, "cgroup.events"), "utf8"));
	} catch (error) {
		// ENODEV: the cgroup was removed between open and read.
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
		throw error;
	}
}

/**
 * Resolves once the cgroup has no process left, including when it is already gone, or once `until`
 * aborts.
 */
function vacated(group: string, until?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		let watcher: ReturnType<typeof watch> | undefined;
		let finished = false;
		const finish = (error?: unknown) => {
			if (finished) return;
			finished = true;
			watcher?.close();
			until?.removeEventListener("abort", abandon);
			if (error) reject(error);
			else resolve();
		};
		const abandon = () => finish();
		if (until?.aborted) return finish();
		until?.addEventListener("abort", abandon, { once: true });
		const check = () => {
			try {
				if (!populated(group)) finish();
			} catch (error) {
				finish(error);
			}
		};
		try {
			// The kernel notifies cgroup.events when the last process leaves, not when the cgroup is removed.
			watcher = watch(join(group, "cgroup.events"), check);
			watcher.on("error", finish);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return finish(error);
		}
		// Registration precedes the read, covering an exit during setup.
		check();
	});
}

/**
 * Whether this process's unified cgroup offers `cgroup.kill` (Linux 5.14), which stops every
 * descendant in a scope at once. Without it a run's scope could never be emptied.
 */
function killable(cgroups = "/sys/fs/cgroup", self = "/proc/self/cgroup"): boolean {
	const unified = readFileSync(self, "utf8")
		.split("\n")
		.find((line) => line.startsWith("0::"));
	return unified !== undefined && existsSync(join(cgroups, unified.slice(3), "cgroup.kill"));
}

/** SIGKILL every process in the cgroup; one already removed has none. */
export function kill(group: string): void {
	let fd: number;
	try {
		fd = openSync(join(group, "cgroup.kill"), fs.O_WRONLY);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENODEV" || (code === "ENOENT" && !existsSync(group))) return;
		throw error;
	}
	try {
		writeSync(fd, "1");
	} catch (error) {
		// Removal can deactivate the open file while the empty cgroup's directory is still visible.
		if (!["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	} finally {
		closeSync(fd);
	}
}

/**
 * Send `signal` to every process in the cgroup tree, as systemd's default `KillMode=control-group`
 * stops a unit; cgroup v2 offers only SIGKILL (`cgroup.kill`) itself. It signals from this process,
 * which handles the signal, rather than through a helper such as `systemctl kill`: inside a Quest
 * scope, a helper starts in the enclosing cgroup while that scope's owner may still be signalling
 * it, and would die of the very signal it forwards. Like systemd, it repeats until a pass finds no
 * process it has not signalled, so one forked meanwhile gets it too. `only` picks which processes get it.
 */
function signalGroup(group: string, signal: NodeJS.Signals, only: (pid: number) => boolean = () => true): void {
	const signalled = new Set<number>();
	for (let fresh = true; fresh;) {
		fresh = false;
		for (const pid of members(group, true)) {
			if (signalled.has(pid)) continue;
			signalled.add(pid);
			fresh = true;
			if (!only(pid)) continue;
			try {
				process.kill(pid, signal);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
		}
	}
}

/**
 * Set for a command a Linux cgroup owner runs: the owner's process group. The owner interrupts the
 * rest of its cgroup on a terminal's Ctrl-C only when the terminal reached that group (see `contain`).
 */
export const OWNER_GROUP = "QUEST_GATE_OWNER_GROUP";

const ownGroup = () => statProcess(readFileSync("/proc/self/stat", "utf8")).group;

/**
 * Whether this process is in its terminal's foreground group but its cgroup owner is not, as when a
 * job-control shell gives a job a foreground group of its own, so a Ctrl-C it got missed the owner.
 */
export function missedOwner(env: NodeJS.ProcessEnv): boolean {
	const stat = readFileSync("/proc/self/stat", "utf8");
	return foregroundStat(stat) && statProcess(stat).group !== env[OWNER_GROUP];
}

/**
 * Whether a process runs outside this process's group, which a terminal's Ctrl-C reached when this
 * process is in its foreground group. A process that has exited is skipped.
 */
function outsideForeground(): (pid: number) => boolean {
	const foreground = ownGroup();
	return (pid) => {
		try {
			return statProcess(readFileSync(`/proc/${pid}/stat`, "utf8")).group !== foreground;
		} catch (error) {
			if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
			throw error;
		}
	};
}

/** The processes in the cgroup tree, optionally leaving signals to nested gate supervisors. */
export function members(group: string, skipGates = false): number[] {
	try {
		const own = readFileSync(join(group, "cgroup.procs"), "utf8").split("\n").filter(Boolean).map(Number);
		const children = readdirSync(group, { withFileTypes: true }).filter(
			(entry) => entry.isDirectory() && !(skipGates && entry.name.startsWith(NESTED_GATE)),
		);
		return [...own, ...children.flatMap((child) => members(join(group, child.name), skipGates))];
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
		throw error;
	}
}

/** The scope's cgroup directory, or undefined once systemd no longer knows the unit. */
export function scopeGroup(unit: string): string | undefined {
	const group = execFileSync("systemctl", ["--user", "show", "--property=ControlGroup", "--value", unit], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	if (!group) return undefined;
	if (!group.endsWith(`/${unit}`)) throw new Error(`unexpected cgroup for ${unit}: ${group}`);
	return join("/sys/fs/cgroup", group);
}

/**
 * The gate scopes bound to `unit` (see `RunOptions.within`). systemd stops them once `unit` stops,
 * but only after its cgroup empties, so whoever confirms `unit` stopped must wait for them too.
 */
function boundTo(unit: string): string[] {
	const show = execFileSync("systemctl", ["--user", "show", "--property=Id,BindsTo", "quest-gate-*.scope"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return show
		.split("\n\n")
		.filter((entry) => /^BindsTo=(.*)$/m.exec(entry)?.[1].split(" ").includes(unit))
		.map((entry) => /^Id=(.*)$/m.exec(entry)![1]);
}

/** Kill every gate scope bound to `unit` and resolve once each is empty. */
async function stopBound(unit: string): Promise<void> {
	for (const bound of boundTo(unit)) await systemdScopes.stop(bound);
}

/** What a measured run ended with: its exit status, and the CPU microseconds its scope used, when they could be read. */
export interface Measured {
	status: number;
	cpu: number | null;
}

/** Check Linux scope support and stop scopes bound to a finished run. */
export const systemdScopes = {
	check() {
		if (process.platform !== "linux" || !killable()) throw new Error(UNSUPPORTED);
		try {
			const version = execFileSync("systemd-run", ["--version"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			const manager = execFileSync("systemctl", ["--user", "show", "--property=Version", "--value"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			if (!(Number(/^systemd (\d+)/.exec(version)?.[1]) >= 254) || !(Number.parseInt(manager, 10) >= 254))
				throw new Error(UNSUPPORTED);
		} catch {
			throw new Error(UNSUPPORTED);
		}
	},

	async stop(unit: string): Promise<void> {
		const group = scopeGroup(unit);
		if (group !== undefined) {
			kill(group);
			await vacated(group);
		}
		await stopBound(unit);
	},
};

/** Own a nested command without moving any of its resource use out of the admitted cgroup. */
export async function subgroup(parent: string, cwd: string, command: string[], options: RunOptions): Promise<Measured> {
	const group = join(parent, `${NESTED_GATE}${randomUUID()}`);
	mkdirSync(group);
	try {
		// A child cgroup has no memory controller while its parent also holds processes.
		const peak = options.resources !== undefined;
		const [argv, env] = peak ? withPeak(command, options.env ?? process.env) : [command, options.env];
		return await contain(
			[
				"/bin/sh",
				"-c",
				'printf "%s\\n" "$$" >"$1/cgroup.procs" || exit 125; shift; ' + handshake(peak),
				"quest-gate",
				group,
			],
			(path) => join("/sys/fs/cgroup", path) === group,
			{
				name: group,
				unsupported: "cannot enter the nested gate cgroup",
				launcher: "/bin/sh",
				emptied: async () => {},
				abandon() {},
				bound: false,
				local: true,
				peak,
			},
			cwd,
			argv,
			{ ...options, env },
		);
	} finally {
		// The launcher can enter the cgroup before its handshake is read.
		if (populated(group)) {
			kill(group);
			await vacated(group);
		}
		removeGroup(group);
	}
}

/** Remove a vacated subgroup and any subgroups whose supervisors did not survive the enclosing kill. */
function removeGroup(group: string): void {
	try {
		for (const entry of readdirSync(group, { withFileTypes: true }))
			if (entry.isDirectory()) removeGroup(join(group, entry.name));
		rmdirSync(group);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** One stage and its separately admitted gate scopes share this unique child of background.slice. */
export function ciSlice(unit: string | null): string | undefined {
	const id = unit && /^quest-ci-([0-9a-f-]+)\.scope$/.exec(unit)?.[1];
	// Each hyphen denotes another slice level.
	return id ? `background-questci${id.replaceAll("-", "")}.slice` : undefined;
}

/** The cgroup of user `uid`'s systemd user manager, below the cgroup v2 root. */
export const userManagerGroup = (uid: number) => `/user.slice/user-${uid}.slice/user@${uid}.service`;

/** The `CPUWeight` of every scope a measured run starts: systemd's default, so each scope weighs as one consumer. */
const SCOPE_WEIGHT = 100;

/**
 * Whether user `uid`'s manager holds the cgroup v2 `cpu` controller, which it delegates only where the host enables
 * it (systemd's default since 252); without it, scopes share the CPU per thread and weights cannot be set.
 */
export function cpuDelegated(uid = process.getuid?.(), cgroups = "/sys/fs/cgroup"): boolean {
	if (uid === undefined) return false;
	try {
		return readFileSync(join(cgroups, userManagerGroup(uid), "cgroup.controllers"), "utf8")
			.trim()
			.split(/\s+/)
			.includes("cpu");
	} catch {
		// Weights only share CPU under contention, so an unreadable layout runs the scope unweighted.
		return false;
	}
}

/**
 * The `CPUWeight` a CI stage's slice (see `ciSlice`) needs so it weighs as many consumers as the gate scopes running in
 * its cgroup `group`, at least one for the stage's own scope, rather than as one against each standalone gate scope.
 */
export function ciSliceWeight(group: string): number {
	let running = 0;
	try {
		for (const entry of readdirSync(group, { withFileTypes: true }))
			if (entry.isDirectory() && entry.name.startsWith(NESTED_GATE) && populated(join(group, entry.name)))
				running++;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// systemd's ceiling.
	return Math.min(10_000, SCOPE_WEIGHT * Math.max(1, running));
}

/**
 * Reweigh CI stage slice `slice`, whose cgroup is `group`, for the gate scopes now running in it (see `ciSliceWeight`),
 * without waiting: the weight only shares CPU, so neither a busy user manager nor an unreadable cgroup delays or fails
 * the gate. Concurrent gates may write in either order, which can leave the weight off by several scopes until the
 * next one starts or ends. The stage reverts the runtime property when it stops the slice (see ci-run.ts).
 */
export function weighCiSlice(slice: string, group: string, env: NodeJS.ProcessEnv = process.env): void {
	if (!cpuDelegated()) return;
	let weight: number;
	try {
		weight = ciSliceWeight(group);
	} catch {
		return;
	}
	const set = spawn("systemctl", ["--user", "set-property", "--runtime", slice, `CPUWeight=${weight}`], {
		env,
		stdio: ["ignore", "ignore", "inherit"],
	});
	set.on("error", () => {});
	set.unref();
}

/**
 * Run a command in a new systemd scope and read its CPU time before releasing the scope. Where the user manager holds
 * the `cpu` controller, the scope gets an explicit `CPUWeight`, which makes systemd enable the controller in each parent
 * slice, so the kernel shares CPU between sibling scopes rather than between their threads: a many-threaded build
 * no longer crowds out a few-threaded test. The slice's own weight against the desktop session is left alone.
 */
export function measuredRun(unit: string, cwd: string, command: string[], options: RunOptions = {}): Promise<Measured> {
	// Once the enclosing owner kills everything it holds, systemd kills this scope too.
	const enclosing = options.within === undefined ? questScope()?.unit : options.within;
	const bound = enclosing ? [`--property=BindsTo=${enclosing}`, "--property=KillSignal=SIGKILL"] : [];
	return contain(
		[
			"systemd-run",
			"--user",
			"--scope",
			"--quiet",
			"--collect",
			`--unit=${unit}`,
			...bound,
			...(cpuDelegated() ? [`--property=CPUWeight=${SCOPE_WEIGHT}`] : []),
			...(options.slice ? [`--slice=${options.slice}`] : []),
			"--expand-environment=no",
			"--",
			"/bin/sh",
			"-c",
			handshake(),
			"quest-gate",
		],
		(path) => path.endsWith(`/${unit}`),
		{
			name: unit,
			unsupported: UNSUPPORTED,
			launcher: "systemd-run",
			emptied: () => stopBound(unit),
			abandon() {
				// Cancels a queued start job outright, so systemd-run exits on its own. Its failure, such
				// as a manager too stuck to answer, leaves systemd-run waiting, which `contain` handles.
				const cancel = spawn("systemctl", ["--user", "stop", "--no-block", unit], {
					env: options.env,
					stdio: "ignore",
				});
				cancel.on("error", () => {});
				cancel.unref();
			},
			bound: Boolean(enclosing),
		},
		cwd,
		command,
		options,
	);
}

/** The CPU microseconds the cgroup used, or null once it is gone. */
export function cgroupUsage(group: string): number | null {
	let stat: string;
	try {
		stat = readFileSync(join(group, "cpu.stat"), "utf8");
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		throw error;
	}
	const usage = /^usage_usec (\d+)$/m.exec(stat)?.[1];
	if (usage === undefined) throw new Error(`cannot read the CPU use of ${group}`);
	return Number(usage);
}

/** Read the resource counters a Linux gate's own cgroup exposes while its holder is alive. */
export function cgroupMetrics(group: string): Partial<CommandMetrics> {
	const read = (file: string): string | undefined => {
		try {
			return readFileSync(join(group, file), "utf8").trim();
		} catch (error) {
			if (["ENOENT", "ENODEV", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? ""))
				return undefined;
			throw error;
		}
	};
	const number = (value: string | undefined): number | null => {
		if (value === undefined || !/^\d+$/.test(value)) return null;
		const n = Number(value);
		return Number.isSafeInteger(n) ? n : null;
	};
	const ms = (us: number | null) => (us === null ? null : us / 1000);
	const fields = (text: string | undefined) =>
		new Map(
			text?.split("\n").map((line) => {
				const [key, value] = line.split(/\s+/);
				return [key!, number(value)] as const;
			}),
		);
	const cpu = fields(read("cpu.stat"));
	const memory = fields(read("memory.events"));
	const io = read("io.stat");
	const sum = (key: string) => {
		if (io === undefined) return null;
		let total = 0;
		for (const line of io.split("\n")) {
			const value = number(new RegExp(`(?:^| )${key}=(\\d+)(?: |$)`).exec(line)?.[1]);
			total += value ?? 0;
		}
		return Number.isSafeInteger(total) ? total : null;
	};
	// “some” measures time with at least one stalled task, including intervals counted by “full”.
	const pressure = (resource: string) =>
		ms(number(/^some .*\btotal=(\d+)$/m.exec(read(`${resource}.pressure`) ?? "")?.[1]));
	return {
		cpuMs: ms(cpu.get("usage_usec") ?? null),
		cpuUserMs: ms(cpu.get("user_usec") ?? null),
		cpuSystemMs: ms(cpu.get("system_usec") ?? null),
		cpuThrottledMs: ms(cpu.get("throttled_usec") ?? null),
		peakMemBytes: number(read("memory.peak")),
		peakSwapBytes: number(read("memory.swap.peak")),
		oomKills: memory.get("oom_kill") ?? null,
		memHighEvents: memory.get("high") ?? null,
		ioReadBytes: sum("rbytes"),
		ioWriteBytes: sum("wbytes"),
		ioReadOps: sum("rios"),
		ioWriteOps: sum("wios"),
		psiCpuMs: pressure("cpu"),
		psiMemMs: pressure("memory"),
		psiIoMs: pressure("io"),
	};
}

/** How `contain` names, signals, and shares its run's cgroup. */
interface Containment {
	/** The run's scope or cgroup. */
	name: string;
	/** Why the command cannot run, prefixed to every failure before it starts. */
	unsupported: string;
	/** The program that starts the handshake shell. */
	launcher: string;
	/** Stop what the cgroup's end leaves to systemd, once the cgroup is empty. */
	emptied(): Promise<void>;
	/** Cancel, without waiting, a start of the cgroup that has not happened yet, so the launcher exits. */
	abandon(): void;
	/**
	 * Whether an enclosing Quest owner kills this cgroup at its own second signal, so a repeated
	 * signal this process receives, which may be a copy of that owner's, leaves the kill to it.
	 */
	bound: boolean;
	/** A child cgroup with a direct launcher that can be killed during startup. */
	local?: boolean;
	/** Read the nested command's peak RSS from the launcher once it exits. */
	peak?: boolean;
}

/**
 * Start the handshake shell through `launch`, admit the command once the shell reports a cgroup
 * that `owns` accepts, and once the command exits, kill whatever is left in that cgroup and wait
 * until it is empty.
 */
function contain(
	launch: string[],
	owns: (path: string) => boolean,
	describe: Containment,
	cwd: string,
	command: string[],
	options: RunOptions,
): Promise<Measured> {
	return new Promise((resolve, reject) => {
		const own = options.cancel ? undefined : interrupts();
		const cancel = options.cancel ?? own!;

		const child = spawn(launch[0], [...launch.slice(1), ...command], {
			cwd,
			env: { ...(options.env ?? process.env), [OWNER_GROUP]: ownGroup() },
			stdio: ["inherit", "inherit", options.stderr ? "pipe" : "inherit", "pipe", "pipe", "pipe"],
		});
		options.stderr?.(child.stderr!);
		const report = child.stdio[3] as Readable;
		const admission = child.stdio[4] as Writable;
		// Closing it releases the process holding the cgroup.
		const hold = child.stdio.at(5)!;
		hold.on("error", () => {});
		let group: string | undefined;
		let admitted = false;
		let interrupted = 0;
		let failure: Error | undefined;
		// Set once the command's processes were asked to stop; aborted once they no longer get time to.
		let signalled = false;
		// Set when a terminal's Ctrl-C asked them, so whatever outlives the command gets `CANCEL_GRACE` to finish.
		let bounded = false;
		const drain = new AbortController();
		let abandonStart: (() => void) | undefined;
		const stop = () => {
			if (interrupted) return;
			interrupted = cancelled(cancel.signal);
			if (!admitted) {
				// The shell reads end-of-file and never starts the command.
				admission.destroy();
				if (group === undefined) describe.abandon();
				return;
			}
			const held = !describe.local && process.env[GROUP] === "1";
			if (!forwards(cancel.signal, held)) {
				if (held) return;
				// A terminal's Ctrl-C reached only its foreground group, which holds this process and its command.
				// Interrupt the rest once, such as `quest test`'s detached task gates and services in their own session.
				signalled = bounded = true;
				try {
					signalGroup(group!, "SIGINT", outsideForeground());
				} catch (error) {
					process.stderr.write(`quest: cannot interrupt every process in ${describe.name}: ${error}\n`);
					drain.abort();
				}
				return;
			}
			const name = requested(cancel.signal);
			signalled = true;
			try {
				signalGroup(group!, name);
			} catch (error) {
				// Such as EPERM from a process running as another user: signal what this process can.
				process.stderr.write(
					`quest: cannot signal every process in ${describe.name}, only its command: ${error}\n`,
				);
				child.kill(name);
				drain.abort();
			}
		};
		const enclosingKill = () => describe.bound && received(cancel.signal) && typeof cancel.kill.reason !== "symbol";
		const terminate = () => {
			stop();
			// The enclosing owner kills this cgroup at its own second signal (see `bound`).
			if (enclosingKill()) return;
			drain.abort();
			if (group) kill(group);
			else abandonStart?.();
		};
		const unfollow = follow(cancel, stop, terminate);
		let abandoned = false;
		// Never killed, the launcher keeps its PID, which a start job queued with it may still adopt
		// (systemd 254 passes the PID alone); if the cgroup ever starts, its shell finds the
		// admission closed and exits. So the run settles without the launcher, unwatched.
		abandonStart = () => {
			if (group !== undefined) return;
			admission.destroy();
			if (describe.local) {
				if (!interrupted)
					failure = new Error(`${describe.unsupported}: the launcher did not report its cgroup`);
				child.kill("SIGKILL");
				return;
			}
			abandoned = true;
			if (!interrupted) describe.abandon();
			cleanup();
			for (const stream of child.stdio) stream?.destroy();
			child.unref();
			if (interrupted) resolve({ status: interrupted, cpu: null });
			else
				reject(
					new Error(
						`the systemd user manager did not start ${describe.name} within ${START_LIMIT / 1000} seconds; see \`systemctl --user list-jobs\``,
					),
				);
		};
		const deadline = setTimeout(abandonStart, START_LIMIT);
		const cleanup = () => {
			clearTimeout(deadline);
			unfollow();
			own?.close();
		};

		// The shell can exit, such as when a deadline signals it, before reading its admission: EPIPE
		// if it closed first, ECONNRESET if it closed with the admission unread. Its exit decides the run.
		admission.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE" && error.code !== "ECONNRESET") failure = error;
		});
		let text = "";
		let peakMemBytes: number | undefined;
		report.setEncoding("utf8");
		report.on("data", (data: string) => {
			text += data;
			if (!text.endsWith("\n")) return;
			if (group !== undefined) {
				if (describe.peak && /^\d+\n$/.test(text)) peakMemBytes = Number(text);
				text = "";
				return;
			}
			const path = text.slice(0, -1);
			text = "";
			// A unique name can never name a later cgroup, so this path stays this run's.
			if (!path.startsWith("/") || path.includes("\n") || !owns(path)) {
				failure = new Error(`${describe.unsupported}: the command ran outside its cgroup (${path})`);
				admission.destroy();
				return;
			}
			group = join("/sys/fs/cgroup", path);
			if (interrupted) return;
			admitted = true;
			options.entered?.(group);
			admission.end("admitted\n");
		});

		child.once("error", (error) => {
			if (abandoned) return;
			hold.destroy();
			cleanup();
			reject(
				(error as NodeJS.ErrnoException).code === "ENOENT"
					? new Error(`${describe.unsupported}: ${describe.launcher} is missing`)
					: error,
			);
		});
		child.once("exit", async (code, signal) => {
			if (abandoned) return;
			let cpu: number | null = null;
			try {
				// Read before anything else, while the holder keeps the cgroup; a run cancelled hard may have lost it.
				if (group) cpu = (options.usage ?? cgroupUsage)(group);
			} catch (error) {
				// The reading only informs the record, so it never changes how the run ends.
				process.stderr.write(`quest: cannot read the CPU ${describe.name} used: ${error}\n`);
			}
			if (admitted && group && options.resources) {
				try {
					// The launcher writes RSS before it exits, but the pipe's last read can arrive after exit.
					if (describe.peak && !report.readableEnded && !report.destroyed)
						await new Promise<void>((resolve) => report.once("close", resolve));
					options.resources(group, peakMemBytes);
				} catch (error) {
					process.stderr.write(`quest: cannot read resources from ${describe.name}: ${error}\n`);
				}
			}
			hold.destroy();
			try {
				// A terminal's Ctrl-C signals its whole foreground group, this process included, before any
				// member can exit, so a command that exits at once on it can still report its exit before this
				// process's own handler runs. That signal is already queued: let it run before deciding.
				if (group && !signalled) await new Promise((resolve) => setImmediate(resolve));
				// Descendants that outlive the command are orphans of this run: stop them.
				if (group) {
					try {
						// Let signalled descendants finish their cleanup, even when their wrappers exit first,
						// until a second signal kills them. Ctrl-C may never reach some, such as a shell's `&` jobs.
						const grace = bounded ? setTimeout(() => drain.abort(), CANCEL_GRACE) : undefined;
						try {
							if (signalled) await vacated(group, drain.signal);
						} finally {
							clearTimeout(grace);
						}
						kill(group);
						await vacated(group);
						await describe.emptied();
					} catch (error) {
						throw new Error(
							`cannot confirm that ${describe.name} stopped: ${error instanceof Error ? error.message : error}`,
						);
					}
				}
				if (failure) throw failure;
				if (!admitted && !interrupted)
					throw new Error(
						`${describe.unsupported}: ${describe.launcher} exited with ${code ?? signal} before the command started`,
					);
				resolve({ status: interrupted || (code ?? 128 + constants.signals[signal!]), cpu });
			} catch (error) {
				reject(error);
			} finally {
				cleanup();
			}
		});
		if (cancel.kill.aborted && !enclosingKill()) abandonStart();
	});
}

/** Matches a Quest scope's unit as a component of a cgroup path. */
const QUEST_SCOPE = /\/(quest-[a-z]+-[0-9a-f-]+\.scope)(?=\/|$)/g;

/**
 * This process's unified cgroup and the innermost Quest scope holding it, which may be the cgroup
 * itself or an ancestor; undefined outside every Quest scope.
 */
export function questScope(self = "/proc/self/cgroup"): { unit: string; group: string } | undefined {
	const path = readFileSync(self, "utf8")
		.split("\n")
		.find((line) => line.startsWith("0::"))
		?.slice(3);
	const unit = path === undefined ? undefined : [...path.matchAll(QUEST_SCOPE)].at(-1)?.[1];
	return unit === undefined ? undefined : { unit, group: join("/sys/fs/cgroup", path!) };
}
