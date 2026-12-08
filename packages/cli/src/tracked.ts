// macOS process ownership for supervised checkout commands. macOS has no cgroup to hold a run, and
// Codex starts each tool command in a session of its own, so neither a process group nor a session
// holds one either. Instead the supervisor tracks the run two ways. It polls `ps` and holds every
// child of a process it holds and every member of a process group one of them leads. It also marks
// the command's environment with the run (`MARKER`), which every descendant inherits unless it clears
// its environment, and holds every process carrying the mark whenever it stops the run. A process
// escapes only by clearing its environment and then leaving its group and losing its held parent
// within one poll, as a daemon started with `env -i` that double-forks does.
import { type ChildProcessWithoutNullStreams, execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { GROUP, cancelled, follow, forwards, interrupts, requested } from "./interrupt";
import { Retained, type Scopes, UNSUPPORTED } from "./supervise";

/** How often a run's tree is read: the longest a process can lose its held parent and still be found. */
export const POLL_MS = 250;

/** How often a run that was killed is read until it is empty. */
const DRAIN_MS = 25;

/** The environment variable naming the run each of its processes belongs to. */
export const MARKER = "QUEST_WORKTREE_RUN";

/**
 * The environment variable naming the process group whose held processes an enclosing run signals,
 * so a nested run in that group leaves forwarding to it (see `forwards`).
 */
export const OWNED = "QUEST_WORKTREE_GROUP";

/** The process group of a running process. */
function processGroup(pid: number): number {
	const output = execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { ...PS_OPTIONS, encoding: "utf8" });
	return Number(output.trim());
}

/** A process in a `ps` snapshot. */
export interface Proc {
	pid: number;
	ppid: number;
	pgid: number;
	/** When it started, which tells a reused PID from its predecessor. */
	start: string;
	/** Exited but not yet reaped: it runs no code. */
	zombie: boolean;
	/** Its environment entries, when the snapshot read them. */
	environment?: string[];
}

/** What a run holds: its processes by PID, with their start times, and the process groups they lead. */
export interface Held {
	processes: Map<number, string>;
	groups: Set<number>;
}

/**
 * This user's processes in `ps -o uid=,pid=,ppid=,pgid=,stat=,lstart=[,command=]` output. Where
 * `ps -E` printed each one's arguments followed by its environment, `args` holds `ps -o pid=,command=`
 * output, the arguments alone, which tells the two apart; a process whose arguments differ there,
 * such as one that started or executed in between, gets no environment.
 */
export function parse(output: string, uid: number, args?: string): Proc[] {
	const argv = new Map<number, string[]>();
	for (const line of args?.split("\n") ?? []) {
		const [pid, ...words] = line.trim().split(/\s+/);
		argv.set(Number(pid), words);
	}
	const procs: Proc[] = [];
	for (const line of output.split("\n")) {
		const [owner, pid, ppid, pgid, stat, ...rest] = line.trim().split(/\s+/);
		if (rest.length < 5 || Number(owner) !== uid) continue;
		procs.push({
			pid: Number(pid),
			ppid: Number(ppid),
			pgid: Number(pgid),
			start: rest.slice(0, 5).join(" "),
			zombie: stat.startsWith("Z"),
			...(args === undefined ? {} : { environment: environment(rest.slice(5), argv.get(Number(pid))) }),
		});
	}
	return procs;
}

/** The words after a process's arguments, or none when they do not start with those arguments. */
function environment(words: string[], args: string[] | undefined): string[] {
	if (args === undefined || args.some((word, index) => words[index] !== word)) return [];
	return words.slice(args.length);
}

const FIELDS = "uid=,pid=,ppid=,pgid=,stat=,lstart=";
// A fixed zone and locale keep start times comparable across supervisors.
const PS_OPTIONS = { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, maxBuffer: 256 * 1024 * 1024 };
const ps = promisify(execFile);
const ARGS = ["-ww", "-A", "-o", "pid=,command="];
const ENVIRONMENTS = ["-wwE", "-A", "-o", `${FIELDS},command=`];

/**
 * Every process of this user; with `environments`, also each one's arguments and environment, which
 * costs about a hundred milliseconds, too much for every poll.
 */
async function snapshot(environments = false): Promise<Proc[]> {
	if (!environments) return parse((await ps("/bin/ps", ["-A", "-o", FIELDS], PS_OPTIONS)).stdout, process.getuid!());
	const args = (await ps("/bin/ps", ARGS, PS_OPTIONS)).stdout;
	return parse((await ps("/bin/ps", ENVIRONMENTS, PS_OPTIONS)).stdout, process.getuid!(), args);
}

function snapshotSync(): Proc[] {
	const read = (args: string[]) => execFileSync("/bin/ps", args, { ...PS_OPTIONS, encoding: "utf8" });
	const args = read(ARGS);
	return parse(read(ENVIRONMENTS), process.getuid!(), args);
}

/**
 * Update `held` from a snapshot and return the held processes still running. It forgets processes
 * that exited, including a PID reused since, then adopts each process carrying `mark`, each child
 * of a held process, and each member of a held group until none is left. It forgets groups no
 * process belongs to any more, since only then can their ID be reused; with `verify`, as for a tree
 * no supervisor watched, it also forgets groups no held process belongs to, since that ID may have
 * been reused unseen.
 */
export function adopt(held: Held, procs: readonly Proc[], mark?: string, verify = false): Proc[] {
	const byPid = new Map(procs.map((proc) => [proc.pid, proc]));
	for (const [pid, start] of held.processes) if (byPid.get(pid)?.start !== start) held.processes.delete(pid);
	const used = new Set(procs.filter((proc) => !verify || held.processes.has(proc.pid)).map((proc) => proc.pgid));
	for (const group of held.groups) if (!used.has(group)) held.groups.delete(group);
	for (let grew = true; grew;) {
		grew = false;
		for (const proc of procs) {
			if (!held.processes.has(proc.pid)) {
				if (proc.zombie) continue;
				const marked = mark !== undefined && proc.environment?.includes(mark);
				if (!marked && !held.processes.has(proc.ppid) && !held.groups.has(proc.pgid)) continue;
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
	return procs.filter((proc) => !proc.zombie && held.processes.has(proc.pid));
}

/** How a tree reads and signals processes; tests substitute a scripted process table. */
export interface System {
	/** Every process of this user, with arguments and environments. */
	snapshot(): Promise<Proc[]>;
	send(pid: number, name: NodeJS.Signals): void;
}

const SYSTEM: System = { snapshot: () => snapshot(true), send };

/**
 * A run's held tree, saved whenever it changes, so that once its supervisor crashes, `live` and
 * `stop` still find what it left.
 */
export class Tree {
	readonly held: Held = { processes: new Map(), groups: new Set() };
	readonly mark: string;
	private saved = "";
	private removed = false;
	/** Whether no supervisor watched it, as for a crashed one's (see `adopt`). */
	private readonly unwatched: boolean;
	private readonly system: System;

	constructor(
		readonly file: string,
		unit: string,
		options: { unwatched?: boolean; system?: System } = {},
	) {
		this.mark = `${MARKER}=${unit}`;
		this.unwatched = options.unwatched ?? false;
		this.system = options.system ?? SYSTEM;
	}

	/** Adopt from `procs` and save the result, returning the held processes still running. */
	update(procs: readonly Proc[]): Proc[] {
		const running = adopt(this.held, procs, this.mark, this.unwatched);
		this.save();
		return running;
	}

	save(): void {
		const text = JSON.stringify({ processes: [...this.held.processes], groups: [...this.held.groups] });
		if (this.removed || text === this.saved) return;
		const temporary = `${this.file}.${process.pid}.tmp`;
		writeFileSync(temporary, text, { mode: 0o600 });
		renameSync(temporary, this.file);
		this.saved = text;
	}

	/** Delete the saved tree once nothing is left to find; it is never saved again. */
	remove(): void {
		this.removed = true;
		rmSync(this.file, { force: true });
	}

	/**
	 * Send `name` to every held process, or only those in `group`, repeating until a pass finds none
	 * it has not signalled, so one forked meanwhile gets it too. Adds each process it signals, all
	 * verified by a snapshot just before, to `signalled`, in order, by `identity`.
	 */
	async signal(name: NodeJS.Signals, group?: number, signalled = new Map<string, number>()): Promise<void> {
		for (;;) {
			const fresh = this.update(await this.system.snapshot()).filter(
				(proc) => !signalled.has(identity(proc)) && (group === undefined || proc.pgid === group),
			);
			if (!fresh.length) return;
			for (const proc of fresh) {
				signalled.set(identity(proc), proc.pid);
				this.system.send(proc.pid, name);
			}
		}
	}

	/** Resolves once no held process in `group` runs, or once `until` aborts. */
	async vacated(interval: number, until: AbortSignal, group: number): Promise<void> {
		while (!until.aborted) {
			const running = this.update(await this.system.snapshot());
			if (!running.some((proc) => proc.pgid === group)) return;
			await sleep(interval);
		}
	}

	/**
	 * Kill every held process and resolve once none runs. Each is stopped first, reading the tree again
	 * until a pass finds no new one: a stopped process can neither fork nor orphan its children, so the
	 * kill reaches every process the tree held, and those forked before their parent stopped. A process
	 * the tree adopts only while draining, such as one that was executing while a snapshot read its
	 * environment and so showed no mark, is stopped and killed in turn rather than waited on.
	 */
	async kill(): Promise<void> {
		// Every process stopped, in order; the first `killed` of them were killed.
		const stopped = new Map<string, number>();
		let killed = 0;
		for (;;) {
			try {
				await this.signal("SIGSTOP", undefined, stopped);
			} finally {
				// Also once stopping failed partway, so no process is left stopped; a saved PID no snapshot
				// confirmed may belong to another process by now, so only the stopped ones.
				for (const pid of [...stopped.values()].slice(killed)) this.system.send(pid, "SIGKILL");
				killed = stopped.size;
			}
			for (;;) {
				const running = this.update(await this.system.snapshot());
				if (!running.length) return;
				if (running.some((proc) => !stopped.has(identity(proc)))) break;
				await sleep(DRAIN_MS);
			}
		}
	}
}

/** A process by PID and start time, which tells it from a later one reusing its PID. */
function identity(proc: Proc): string {
	return `${proc.pid} ${proc.start}`;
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

/** Owns runs by their tracked process trees, saved in `directory`. */
export class TrackedScopes implements Scopes {
	constructor(private readonly directory: string) {}

	private file(unit: string): string {
		if (!/^[\w.-]+$/.test(unit)) throw new Error(`invalid run name: ${unit}`);
		return join(this.directory, `${unit}.json`);
	}

	/** The tree a crashed supervisor saved, or undefined when it left none. */
	private load(unit: string): Tree | undefined {
		const tree = new Tree(this.file(unit), unit, { unwatched: true });
		let text: string;
		try {
			text = readFileSync(tree.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		const { processes, groups } = JSON.parse(text) as { processes: [number, string][]; groups: number[] };
		for (const [pid, start] of processes) tree.held.processes.set(pid, start);
		for (const group of groups) tree.held.groups.add(group);
		return tree;
	}

	check(): void {
		if (process.platform !== "darwin") throw new Error(UNSUPPORTED);
	}

	live(unit: string): boolean {
		const tree = this.load(unit);
		if (!tree) return false;
		if (tree.update(snapshotSync()).length) return true;
		tree.remove();
		return false;
	}

	async stop(unit: string): Promise<void> {
		const tree = this.load(unit);
		if (!tree) return;
		await tree.kill();
		tree.remove();
	}

	run(unit: string, cwd: string, command: string[], options: Parameters<Scopes["run"]>[3] = {}): Promise<number> {
		return new Promise((resolve, reject) => {
			// Throwing here rejects the run before its command starts, so the registry drops it.
			mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			const tree = new Tree(this.file(unit), unit);
			// Quest's own process group, which the command shares.
			const group = processGroup(process.pid);
			const own = options.cancel ? undefined : interrupts();
			const cancel = options.cancel ?? own!;
			const pipe = options.spawned ? "pipe" : "inherit";
			// The command stays in Quest's session and process group, keeping the terminal, so a terminal's
			// Ctrl-C reaches it as it reaches Quest. Quest signals every process it holds in that group, so a nested
			// Quest in that group (see `OWNED`) leaves its own command, which stays in the group too, to it.
			const child = spawn("/bin/sh", ["-c", HANDSHAKE, "quest-worktree", ...command], {
				cwd,
				env: { ...(options.env ?? process.env), [MARKER]: unit, [OWNED]: String(group) },
				stdio: [pipe, pipe, pipe, "pipe"],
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
				// Whether Quest forwards it or the terminal already delivered it, the command's group got the signal.
				signalled = true;
				if (!forwards(cancel.signal, process.env[GROUP] === "1" || process.env[OWNED] === String(group)))
					return;
				// As a terminal signals its foreground group. Other groups, such as Codex's tool commands or a
				// nested gate's command, are left to the process that started them, and killed with the rest
				// once the command's group has stopped.
				tree.signal(requested(cancel.signal), group).catch((error) => {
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
							if (signalled) await tree.vacated(POLL_MS, drain.signal, group);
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
	}
}
