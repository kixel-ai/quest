// Cancellation and signal forwarding for commands that Quest owns.
import { dlopen } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { basename } from "node:path";

/** How a caller cancels a running command: `signal` asks it to stop, and `kill` stops it outright. */
export interface Cancellation {
	/** Aborted with the name of the signal to deliver; any other reason asks for SIGTERM. */
	signal: AbortSignal;
	kill: AbortSignal;
}

/** A `Cancellation` its holder can request, a second request killing the command. */
export interface Canceller extends Cancellation {
	stop(reason: unknown): void;
	force(reason?: unknown): void;
}

export interface Interrupts extends Canceller {
	close(): void;
}

/** A command stopped because Quest received an operating-system signal. */
export class Interrupted extends Error {
	override readonly name = "AbortError";

	constructor(readonly signal: NodeJS.Signals) {
		super(`interrupted by ${signal}`);
	}
}

/** A cancellation nothing has requested yet. */
export function canceller(): Canceller {
	const signal = new AbortController();
	const kill = new AbortController();
	return {
		signal: signal.signal,
		kill: kill.signal,
		stop: (reason) => signal.abort(reason),
		force: (reason) => kill.abort(reason),
	};
}

/**
 * Follow Quest's own SIGINT, SIGTERM, and SIGHUP until closed: the first aborts `signal` with its
 * name, and any later one aborts `kill`. When the first is a SIGTERM that Just may also forward (see
 * `relayedByJust`), one more SIGTERM is taken as that copy rather than as a second signal.
 */
export function interrupts(): Interrupts {
	const cancel = canceller();
	let copy = false; // Whether one more SIGTERM may still be Just's copy of the first.
	const handle = (name: NodeJS.Signals) => {
		if (!cancel.signal.aborted) {
			copy = name === "SIGTERM" && relayedByJust();
			cancel.stop(name);
		} else if (copy && name === "SIGTERM") copy = false;
		else cancel.force();
	};
	const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((name) => [name, () => handle(name)] as const);
	for (const [name, handler] of handlers) process.on(name, handler);
	return {
		...cancel,
		close() {
			for (const [name, handler] of handlers) process.off(name, handler);
		},
	};
}

/**
 * Call `stop` once asked to cancel and `terminate` once killed, even if that already happened, and
 * return the function that stops following.
 */
export function follow(cancel: Cancellation, stop: () => void, terminate: () => void): () => void {
	cancel.signal.addEventListener("abort", stop, { once: true });
	cancel.kill.addEventListener("abort", terminate, { once: true });
	if (cancel.kill.aborted) terminate();
	else if (cancel.signal.aborted) stop();
	return () => {
		cancel.signal.removeEventListener("abort", stop);
		cancel.kill.removeEventListener("abort", terminate);
	};
}

/** The signal an aborted `Cancellation.signal` asks to deliver. */
export function requested(signal: AbortSignal): NodeJS.Signals {
	const name = signal.reason;
	return typeof name === "string" && name in constants.signals ? (name as NodeJS.Signals) : "SIGTERM";
}

/** The status a shell reports for a command that the requested signal stopped. */
export function cancelled(signal: AbortSignal): number;
export function cancelled(signal: NodeJS.Signals): number;
export function cancelled(signal: AbortSignal | NodeJS.Signals): number {
	return 128 + constants.signals[typeof signal === "string" ? signal : requested(signal)];
}

/** A running process, by the fields that say who started it and which signals reach it. */
interface Process {
	pid: number;
	parent: number;
	group: number;
	/** Session leader, also for groups created by a job-control shell. */
	session: number;
	name: string;
}

/** A process from its /proc/<pid>/stat line, or undefined for a zombie. The name in parentheses may hold spaces. */
export function statProcess(stat: string): Process | undefined {
	const end = stat.lastIndexOf(")");
	const [state, parent, group, session] = stat.slice(end + 2).split(" ");
	if (state === "Z" || state === "X") return undefined;
	const name = stat.slice(stat.indexOf("(") + 1, end);
	return {
		pid: Number.parseInt(stat, 10),
		parent: Number(parent),
		group: Number(group),
		session: Number(session),
		name,
	};
}

// Darwin ps shows a session pointer, not its leader. getsid also distinguishes nested gates
// (new sessions) from shell jobs (new groups in the same session).
const darwin =
	process.platform === "darwin"
		? dlopen("/usr/lib/libSystem.B.dylib", { getsid: { args: ["i32"], returns: "i32" } })
		: undefined;

/** Every running process on a POSIX host. Zombies, and the exiting processes macOS reports, run no code, so none count. */
export function processes(): Process[] {
	if (process.platform === "linux")
		return readdirSync("/proc").flatMap((pid) => {
			if (!/^\d+$/.test(pid)) return [];
			try {
				return statProcess(readFileSync(`/proc/${pid}/stat`, "utf8")) ?? [];
			} catch {
				return []; // Gone since the listing.
			}
		});
	const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,comm="], { encoding: "utf8" });
	if (ps.status !== 0) throw new Error(`cannot list processes: ${ps.error?.message ?? ps.stderr.trim()}`);
	return ps.stdout.split("\n").flatMap((line) => {
		const [, pid, parent, group, state, name] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) ?? [];
		if (pid === undefined || /^Z|E/.test(state!)) return [];
		return {
			pid: Number(pid),
			parent: Number(parent),
			group: Number(group),
			session: darwin!.symbols.getsid(Number(pid)),
			name: basename(name!),
		};
	});
}

/** How `signalGroup` reaches process groups and lists the running processes; tests inject their own. */
export interface GroupProbe {
	platform: NodeJS.Platform;
	kill(pid: number, signal: NodeJS.Signals | 0): void;
	processes(): Process[];
}

const system: GroupProbe = {
	platform: process.platform,
	kill: (pid, signal) => process.kill(pid, signal),
	processes,
};

/**
 * Signal an owned POSIX process group (0 only probes it), returning false once the group has stopped.
 * Throws on any failure other than the group having stopped.
 */
export function signalGroup(group: number, name: NodeJS.Signals | 0, probe = system): boolean {
	try {
		probe.kill(-group, name);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		// macOS can return EPERM while the last members are exiting.
		if (code !== "EPERM" || probe.platform !== "darwin") throw error;
		if (probe.processes().some((member) => member.group === group)) throw error;
		return false;
	}
}

/**
 * Whether Just is this process's parent and shares its process group. Just forwards each SIGTERM it
 * gets to the command it runs, so a SIGTERM sent to that group reaches this process twice: once
 * directly, and once as Just's copy.
 */
function relayedByJust(): boolean {
	if (process.platform === "win32") return false;
	const all = processes();
	const parent = all.find(({ pid }) => pid === process.ppid);
	return parent?.name === "just" && parent.group === all.find(({ pid }) => pid === process.pid)?.group;
}

/** How often gate and admit check their caller. */
export const PARENT_POLL_MS = 250;

/** Whether the caller still runs. POSIX reparents orphans; Windows keeps the dead parent's PID. */
export function parentRuns(parent: number): boolean {
	return process.platform === "win32" ? pidRuns(parent) : process.ppid === parent;
}

/** A permission error still identifies a live process. */
export function pidRuns(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}
