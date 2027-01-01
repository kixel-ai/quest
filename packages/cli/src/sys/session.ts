// The agent session running a command: every harness names its sessions in their commands' environment, and an agent one
// harness starts inherits the other's variable, so the process tree says which of several is calling.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** A session a harness names in a command's environment. */
export interface EnvSession {
	harness: string;
	session: string;
}

/** The variable each harness names its session in. */
const VARIABLES = [
	["claude", "CLAUDE_CODE_SESSION_ID"],
	["codex", "CODEX_THREAD_ID"],
	["agy", "ANTIGRAVITY_CONVERSATION_ID"],
] as const;

/**
 * Every session the environment names. A Claude Code sub-agent's commands carry its parent's ID, and an agent one
 * harness starts inherits the other's variable, so it may name several, none of which is known to be the caller.
 */
export function envSessions(env: NodeJS.ProcessEnv = process.env): EnvSession[] {
	return VARIABLES.flatMap(([harness, variable]) => {
		const session = env[variable];
		return session ? [{ harness, session }] : [];
	});
}

/** The session of `harness` the environment names, whether or not it is the caller. */
export const envSession = (env: NodeJS.ProcessEnv, harness: (typeof VARIABLES)[number][0]): string | undefined =>
	envSessions(env).find((each) => each.harness === harness)?.session;

/** An ancestor of this process, nearest first, with its command line. */
export interface Ancestor {
	pid: number;
	command: string[];
}

/** The arguments in a `/proc/<pid>/cmdline`, which ends each, even an empty one, with a NUL. */
export const procArguments = (cmdline: string): string[] => cmdline.replace(/\0$/, "").split("\0");

/**
 * The processes above this one, nearest first, as far as can be seen: none on Windows. macOS's `ps` joins a command's
 * arguments with spaces, so there an argument holding a space reads as several.
 */
export function ancestors(): Ancestor[] {
	const found: Ancestor[] = [];
	if (process.platform === "linux") {
		const parent = (pid: number) => {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
		};
		try {
			for (let pid = parent(process.pid); pid > 1; pid = parent(pid))
				found.push({ pid, command: procArguments(readFileSync(`/proc/${pid}/cmdline`, "utf8")) });
		} catch (error) {
			// One that just exited, or that /proc hides as another user's, ends what can be seen.
			if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
		return found;
	}
	if (process.platform !== "darwin") return found;
	const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 1 << 26 });
	if (ps.status !== 0) return found;
	const rows = new Map(
		ps.stdout.split("\n").flatMap((line) => {
			const [, pid, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
			return pid === undefined ? [] : [[Number(pid), { parent: Number(parent), command: command!.split(" ") }]];
		}),
	);
	for (let pid = rows.get(process.pid)?.parent; pid !== undefined && pid > 1; pid = rows.get(pid)?.parent)
		found.push({ pid, command: rows.get(pid)?.command ?? [] });
	return found;
}

/** An agent's process above this one. */
export interface AgentProcess extends Ancestor {
	harness: (typeof VARIABLES)[number][0];
}

/** The agents this process runs under, nearest first. Claude Code names its process itself; the others go by name. */
export function agentProcesses(env: NodeJS.ProcessEnv, above: Ancestor[] = ancestors()): AgentProcess[] {
	return above.flatMap(({ pid, command }) => {
		const program = basename(command[0] ?? "");
		const harness =
			pid === Number(env.CLAUDE_PID) ? "claude" : (["codex", "agy"] as const).find((name) => name === program);
		return harness === undefined ? [] : [{ harness, pid, command }];
	});
}

/** A session, and the process that ends with it, or null where none is known to. */
export type Calling = EnvSession & { pid: number | null };

/** A Codex process that serves several sessions, or one command of a session, so its end says nothing of one session's. */
const CODEX_SERVER = /-server$|^sandbox$|^--codex-run-as/;

/**
 * The session running this command, and the process that ends with it, or null where none is known to: a shared Codex app
 * server, Antigravity, Windows, or a command no longer under its session. An agent
 * one harness starts inherits the other's variables, so the nearest process says which session is calling.
 */
export function callingSession(env: NodeJS.ProcessEnv, above?: Ancestor[]): Calling {
	const named = envSessions(env);
	// A person's shell still becomes a hold's owner, so one it continues never reads as its previous session's.
	if (named.length === 0) return { harness: "none", session: "none", pid: null };
	for (const { harness, pid, command } of agentProcesses(env, above)) {
		const session = named.find((each) => each.harness === harness);
		if (session === undefined) continue;
		const shared = harness === "agy" || (harness === "codex" && command.some((arg) => CODEX_SERVER.test(arg)));
		return { ...session, pid: shared ? null : pid };
	}
	return { ...named[0]!, pid: null };
}
