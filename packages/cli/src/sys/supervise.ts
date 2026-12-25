// Owning a command's descendants: a gated command runs as the leader of its own session, in a systemd user scope where
// one is available, and everything it started is stopped once it ends.
import { type ExecFileSyncOptionsWithStringEncoding, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants, hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { type Cancellation, follow, processes, requested, signalGroup } from "@kixel-ai/quest-local/sys/interrupt";
import { stubbed } from "../ci/job";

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
export function reap(leader: number): void {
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
	for (const group of new Set(found.map(({ group }) => group))) send(group, "SIGKILL");
}

/** Captured, silent, and bounded, since a broken user bus can hang. */
const SYSTEMD: ExecFileSyncOptionsWithStringEncoding = {
	encoding: "utf8",
	stdio: ["ignore", "pipe", "ignore"],
	timeout: 10_000,
};

/** Whether a systemd user manager can hold a command in a scope; `--expand-environment` needs systemd 254. */
function userManager(): boolean {
	if (process.platform !== "linux") return false;
	try {
		execFileSync("systemctl", ["--user", "show", "--property=Version"], SYSTEMD);
		return Number(/^systemd (\d+)/.exec(execFileSync("systemd-run", ["--version"], SYSTEMD))?.[1]) >= 254;
	} catch {
		return false;
	}
}

/** Names the scope that holds a command to the gates it runs. */
const UNIT = "QUEST_GATE_UNIT";

/** A name for a systemd scope to hold one command, or undefined without a user manager. */
export const scopeUnit = (env: NodeJS.ProcessEnv = process.env) =>
	env[UNIT] || userManager() ? `quest-gate-${randomUUID()}.scope` : undefined;

/** SIGKILL whatever scope `unit` still holds (see its `KillSignal`), returning once it is empty, or throwing when a broken user bus never answers. */
export function stopScope(unit: string, timeout = SYSTEMD.timeout): void {
	const { error, status, stderr } = spawnSync("systemctl", ["--user", "stop", unit], { encoding: "utf8", timeout });
	// 5: systemd already collected the scope, whose last process exited.
	if (status !== 0 && status !== 5)
		throw new Error(`cannot confirm that ${unit} stopped: ${error?.message ?? stderr.trim()}`);
}

/** How `supervise` runs a command. */
export interface SuperviseOptions {
	/** Whether an enclosing gate already runs the command at its priority. */
	nested?: boolean;
	/** The systemd scope to hold the command in, from `scopeUnit`. */
	unit?: string;
	/** The caller's deadline in milliseconds, past which systemd ends the scope even if this process was killed. */
	timeout?: number;
}

/**
 * Run a command with inherited streams and resolve with its exit status once everything it started has stopped.
 *
 * On POSIX the command leads a session of its own, so a terminal's signals reach only Quest, which delivers each
 * exactly once, to every group of that session: a nested gate in it passes the signal on to its own. After a signal,
 * processes that outlive the command get to finish their cleanup, until a second signal kills them; a Ctrl-C
 * bounds that by `CANCEL_GRACE`, since a shell's `&` jobs ignore it.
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
	{ nested = false, unit, timeout }: SuperviseOptions = {},
): Promise<number> {
	if (process.platform === "win32") return job(command, env, cancel);
	const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${unit}`].concat(
		["--slice=background.slice", "--property=CPUWeight=100", "--property=KillSignal=SIGKILL"],
		env[UNIT] ? [`--property=BindsTo=${env[UNIT]}`, `--property=After=${env[UNIT]}`] : [],
		timeout === undefined ? [] : [`--property=RuntimeMaxSec=${timeout + ORPHAN_GRACE}ms`],
		["--expand-environment=no", "--"],
	);
	// `nice` also exits 127 for a missing command, as a shell does.
	const niceness = unit || nested ? "0" : "10";
	const [file, ...args] = [...(unit ? scope : []), "nice", "-n", niceness, "--", ...command];
	const child = spawn(file!, args, {
		env: unit ? { ...env, [UNIT]: unit } : env,
		stdio: "inherit",
		detached: true,
	});
	const exit = new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
	});
	const { pid } = child;
	if (pid === undefined) return exit; // It never started.
	const unfollow = follow(
		cancel,
		() => {
			for (const group of new Set([pid, ...session(pid).map(({ group }) => group)]))
				send(group, requested(cancel.signal));
		},
		() => reap(pid),
	);
	try {
		const status = await exit;
		const drained = cancel.signal.reason === "SIGINT" ? performance.now() + CANCEL_GRACE : Infinity;
		while (cancel.signal.aborted && !cancel.kill.aborted && performance.now() < drained) {
			if (session(pid).length === 0) break;
			await sleep(DRAIN_MS, undefined, { signal: cancel.kill }).catch(() => {});
		}
		return status;
	} finally {
		unfollow();
		if (unit) stopScope(unit);
		else reap(pid);
	}
}

/**
 * Run the command under a stub in a Windows Job Object, which stops every descendant once the stub exits (see job.ts).
 * A console's Ctrl-C reaches every process on it, so only Quest's own cancellation, such as a deadline, ends the stub.
 */
export async function job(command: string[], env: NodeJS.ProcessEnv, cancel: Cancellation): Promise<number> {
	const [[file, ...args], stub] = stubbed(command, env);
	const child = spawn(file!, args, { env: stub, stdio: "inherit" });
	const unfollow = follow(
		cancel,
		() => void (typeof cancel.signal.reason === "string" || child.kill()),
		() => void child.kill("SIGKILL"),
	);
	try {
		return await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
		});
	} finally {
		unfollow();
	}
}
