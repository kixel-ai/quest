// macOS process ownership for supervised checkout commands. macOS has no cgroup to hold a run, and
// Codex starts each tool command in a session of its own, so neither a process group nor a session
// holds one either. Instead the supervisor polls `ps` and tracks the run's process tree: it holds
// every child of a process it holds, and every member of a process group one of them leads. A
// process escapes only by leaving its group and losing its held parent within one poll, as a
// daemon that double-forks into a session of its own does.
import { type ChildProcessWithoutNullStreams, execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { GROUP, cancelled, follow, interrupts, requested } from "./interrupt";
import { Retained, type Scopes, UNSUPPORTED } from "./supervise";

/** How often a run's tree is read: the longest a process can lose its held parent and still be found. */
export const POLL_MS = 250;

/** How often a run that was killed is read until it is empty. */
const DRAIN_MS = 25;

/** A process in a `ps` snapshot. */
export interface Proc {
	pid: number;
	ppid: number;
	pgid: number;
	/** When it started, which tells a reused PID from its predecessor. */
	start: string;
	/** Exited but not yet reaped: it runs no code. */
	zombie: boolean;
}

/** What a run holds: its processes by PID, with their start times, and the process groups they lead. */
export interface Held {
	processes: Map<number, string>;
	groups: Set<number>;
}

/** This user's processes in `ps -o uid=,pid=,ppid=,pgid=,stat=,lstart=` output. */
export function parse(output: string, uid: number): Proc[] {
	const procs: Proc[] = [];
	for (const line of output.split("\n")) {
		const [owner, pid, ppid, pgid, stat, ...start] = line.trim().split(/\s+/);
		if (start.length === 0 || Number(owner) !== uid) continue;
		procs.push({
			pid: Number(pid),
			ppid: Number(ppid),
			pgid: Number(pgid),
			start: start.join(" "),
			zombie: stat.startsWith("Z"),
		});
	}
	return procs;
}

const PS = ["/bin/ps", ["-A", "-o", "uid=,pid=,ppid=,pgid=,stat=,lstart="]] as const;
// A fixed zone and locale keep start times comparable across supervisors.
const PS_OPTIONS = { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, maxBuffer: 64 * 1024 * 1024 };
const ps = promisify(execFile);

/** Every process of this user. */
async function snapshot(): Promise<Proc[]> {
	return parse((await ps(...PS, PS_OPTIONS)).stdout, process.getuid!());
}

function snapshotSync(): Proc[] {
	return parse(execFileSync(...PS, { ...PS_OPTIONS, encoding: "utf8" }), process.getuid!());
}

/**
 * Update `held` from a snapshot and return the held processes still running. It forgets processes
 * that exited, including a PID reused since, adopts each child of a held process and each member of
 * a held group until none is left, and forgets groups no process belongs to any more, since only
 * then can their ID be reused.
 */
export function adopt(held: Held, procs: readonly Proc[]): Proc[] {
	const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
	for (const [pid, start] of held.processes) if (byPid.get(pid)?.start !== start) held.processes.delete(pid);
	for (let grew = true; grew;) {
		grew = false;
		for (const proc of procs) {
			if (!held.processes.has(proc.pid)) {
				if (proc.zombie || !(held.processes.has(proc.ppid) || held.groups.has(proc.pgid))) continue;
				held.processes.set(proc.pid, proc.start);
				grew = true;
			}
			// A process leads the group whose ID is its own PID, which only it could have created.
			if (proc.pid === proc.pgid && !held.groups.has(proc.pgid)) {
				held.groups.add(proc.pgid);
				grew = true;
			}
		}
	}
	const used = new Set(procs.map((proc) => proc.pgid));
	for (const group of held.groups) if (!used.has(group)) held.groups.delete(group);
	return procs.filter((proc) => !proc.zombie && held.processes.has(proc.pid));
}

/**
 * A run's held tree, saved whenever it changes, so that once its supervisor crashes, `live` and
 * `stop` still find what it left.
 */
class Tree {
	readonly held: Held = { processes: new Map(), groups: new Set() };
	private saved = "";

	constructor(readonly file: string) {}

	static file(unit: string): string {
		if (!/^[\w.-]+$/.test(unit)) throw new Error(`invalid run name: ${unit}`);
		const state = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
		return join(state, "quest", "scopes", `${unit}.json`);
	}

	/** The tree a crashed supervisor saved, or undefined when it left none. */
	static load(unit: string): Tree | undefined {
		const tree = new Tree(Tree.file(unit));
		try {
			tree.saved = readFileSync(tree.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		const { processes, groups } = JSON.parse(tree.saved) as { processes: [number, string][]; groups: number[] };
		for (const [pid, start] of processes) tree.held.processes.set(pid, start);
		for (const group of groups) tree.held.groups.add(group);
		return tree;
	}

	/** Adopt from `procs` and save the result, returning the held processes still running. */
	update(procs: readonly Proc[]): Proc[] {
		const running = adopt(this.held, procs);
		this.save();
		return running;
	}

	save(): void {
		const text = JSON.stringify({ processes: [...this.held.processes], groups: [...this.held.groups] });
		if (text === this.saved) return;
		mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
		const temporary = `${this.file}.${process.pid}.tmp`;
		writeFileSync(temporary, text, { mode: 0o600 });
		renameSync(temporary, this.file);
		this.saved = text;
	}

	remove(): void {
		rmSync(this.file, { force: true });
		this.saved = "";
	}

	/**
	 * Send `name` to every held process, or only those in `group`, repeating until a pass finds none
	 * it has not signalled, so one forked meanwhile gets it too.
	 */
	async signal(name: NodeJS.Signals, group?: number): Promise<void> {
		const signalled = new Set<number>();
		for (;;) {
			const fresh = this.update(await snapshot()).filter(
				(proc) => !signalled.has(proc.pid) && (group === undefined || proc.pgid === group),
			);
			if (!fresh.length) return;
			for (const proc of fresh) {
				signalled.add(proc.pid);
				send(proc.pid, name);
			}
		}
	}

	/** Resolves once no held process, or none in `group`, runs, or once `until` aborts. */
	async vacated(interval: number, until?: AbortSignal, group?: number): Promise<void> {
		while (!until?.aborted) {
			const running = this.update(await snapshot());
			if (!running.some((proc) => group === undefined || proc.pgid === group)) return;
			await sleep(interval);
		}
	}

	/**
	 * Kill every held process and resolve once none runs. Each is stopped first, reading the tree again
	 * until a pass finds no new one: a stopped process can neither fork nor orphan its children, so the
	 * kill reaches the whole tree.
	 */
	async kill(): Promise<void> {
		await this.signal("SIGSTOP");
		for (const pid of this.held.processes.keys()) send(pid, "SIGKILL");
		await this.vacated(DRAIN_MS);
	}
}

function send(pid: number, name: NodeJS.Signals): void {
	try {
		process.kill(pid, name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

/** The shell waits until the supervisor saved it as the tree's root before it executes the command. */
const HANDSHAKE = 'read -r admitted <&3 || exit 125; exec 3<&-; exec "$@"';

export const trackedScopes: Scopes = {
	check() {
		if (process.platform !== "darwin") throw new Error(UNSUPPORTED);
	},

	live(unit) {
		const tree = Tree.load(unit);
		if (!tree) return false;
		if (tree.update(snapshotSync()).length) return true;
		tree.remove();
		return false;
	},

	async stop(unit) {
		const tree = Tree.load(unit);
		if (!tree) return;
		await tree.kill();
		tree.remove();
	},

	run(unit, cwd, command, options = {}) {
		const tree = new Tree(Tree.file(unit));
		return new Promise((resolve, reject) => {
			const own = options.cancel ? undefined : interrupts();
			const cancel = options.cancel ?? own!;
			const pipe = options.spawned ? "pipe" : "inherit";
			// The command leads a session of its own, so its group holds every descendant that stays in it, even
			// once orphaned. It has no controlling terminal: a terminal's signals reach it only through Quest,
			// which forwards them to its group, so a nested Quest (see `GROUP`) does not forward them again.
			const child = spawn("/bin/sh", ["-c", HANDSHAKE, "quest-worktree", ...command], {
				cwd,
				env: { ...(options.env ?? process.env), [GROUP]: "1" },
				stdio: [pipe, pipe, pipe, "pipe"],
				detached: true,
			});
			options.spawned?.(child as ChildProcessWithoutNullStreams);
			const admission = child.stdio[3] as Writable;
			admission.on("error", () => {}); // A shell refused admission exits without reading.
			let admitted = false;
			let exited = false;
			let interrupted = 0;
			// Set once the command's group was asked to stop; aborted once it no longer gets time to.
			let signalled = false;
			const drain = new AbortController();
			let failure: unknown;
			// The tree can no longer be followed, so the command is killed and the run kept for reconciliation.
			const lost = (error: unknown) => {
				failure ??= new Retained(`lost track of ${unit}: ${error instanceof Error ? error.message : error}`);
				child.kill("SIGKILL");
			};

			const stop = () => {
				if (interrupted) return;
				interrupted = cancelled(cancel.signal);
				if (!admitted) {
					admission.destroy(); // The shell reads end-of-file and never starts the command.
					return;
				}
				signalled = true;
				// As a terminal signals its foreground group. Other groups, such as Codex's tool commands, are left to
				// the process that started them, and killed with the rest once the command's group has stopped.
				tree.signal(requested(cancel.signal), child.pid).catch((error) => {
					// Such as EPERM from a process running as another user: signal what this process can.
					process.stderr.write(`quest: cannot signal every process in ${unit}, only its command: ${error}\n`);
					child.kill(requested(cancel.signal));
					drain.abort();
				});
			};
			const terminate = () => {
				stop();
				drain.abort();
				if (admitted) tree.kill().catch(lost);
			};
			const unfollow = follow(cancel, stop, terminate);

			const admit = async () => {
				const root = (await snapshot()).find((proc) => proc.pid === child.pid);
				if (exited) return;
				if (!root) throw new Error(`cannot find the shell of ${unit}`);
				tree.held.processes.set(root.pid, root.start);
				tree.held.groups.add(root.pid);
				tree.save(); // Before the command starts, so a crash never loses it.
				if (interrupted) return;
				admitted = true;
				admission.end("admitted\n");
				// Read until the command exits, so what it leaves behind is known when it does.
				while (!exited) {
					await sleep(POLL_MS);
					const procs = await snapshot();
					if (!exited) tree.update(procs);
				}
			};

			child.once("error", (error: NodeJS.ErrnoException) => {
				unfollow();
				own?.close();
				reject(error.code === "ENOENT" ? new Error(`${UNSUPPORTED}: /bin/sh is missing`) : error);
			});
			child.once("spawn", () => {
				admit().catch((error) => {
					if (admitted) return lost(error);
					failure ??= error;
					admission.destroy();
				});
			});
			child.once("exit", async (code, name) => {
				exited = true;
				try {
					if (admitted) {
						try {
							// The command's group got the signal, so let each member finish its own cleanup until a second signal.
							if (signalled) await tree.vacated(POLL_MS, drain.signal, child.pid);
							// Descendants that outlive the command are orphans of this run: stop them.
							await tree.kill();
						} catch (error) {
							throw new Retained(
								`cannot confirm that ${unit} stopped: ${error instanceof Error ? error.message : error}`,
							);
						}
					}
					tree.remove();
					if (failure) throw failure;
					if (!admitted && !interrupted)
						throw new Error(
							`${UNSUPPORTED}: its shell exited with ${code ?? name} before the command started`,
						);
					resolve(interrupted || (code ?? 128 + constants.signals[name!]));
				} catch (error) {
					reject(error);
				} finally {
					unfollow();
					own?.close();
				}
			});
		});
	},
};
