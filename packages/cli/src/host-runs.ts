import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { argvName, recipeWord } from "@kixel-ai/quest-core/core";
import type { Waiting } from "./gate";
import { GitError, git } from "./git";
import { runs } from "./program";
import { type EnvSession, appendLog, envSessions, logDirectory } from "./waits";
import { worktreePath } from "./worktree";

/** The subset of gate measurements handed to a task runner. */
export interface UnitMetrics {
	cpuMs: number | null;
	peakMemBytes: number | null;
	ioReadBytes: number | null;
	ioWriteBytes: number | null;
}

/** Resources accounted to one gate, with null for counters its owner does not provide. */
export interface CommandMetrics extends UnitMetrics {
	cpuUserMs: number | null;
	cpuSystemMs: number | null;
	cpuThrottledMs: number | null;
	peakSwapBytes: number | null;
	oomKills: number | null;
	memHighEvents: number | null;
	ioReadOps: number | null;
	ioWriteOps: number | null;
	psiCpuMs: number | null;
	psiMemMs: number | null;
	psiIoMs: number | null;
}

interface GateSource {
	context: "agent" | "ci" | "land" | "manual";
	repository: string | null;
	command: string;
	recipe: string | null;
	task: string | null;
	crate: string | null;
}

interface GateEnd {
	start: string;
	admitted: string | null;
	end: string;
	waitReason: Waiting | null;
	exit: number;
	cancelled: boolean;
}

/** A local gate measurement, independent of the session record wire format. */
export type HostGateRun = { kind: "gate" } & GateSource & GateEnd & CommandMetrics & Partial<EnvSession>;

/** A wait incurred before launching an agent. */
export type AgentAdmitWait = {
	kind: "agent-admit";
	start: string;
	end: string;
	waitReason: Waiting;
} & Partial<EnvSession>;

export const isoTime = (ms: number) => new Date(ms).toISOString();

const SESSION = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TASK = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CRATE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const SLUG = /^[A-Za-z0-9_.-]+$/;

/** A caller's session identity only when its harness supplied a session ID. */
export function hostCaller(env: NodeJS.ProcessEnv): EnvSession | undefined {
	return envSessions(env).find(({ session }) => SESSION.test(session));
}

/** The `owner/repo` of the checkout at `cwd`'s `origin`, without credentials or host, or null. */
export function repository(cwd: string): string | null {
	let remote: string;
	try {
		remote = git(cwd, ["remote", "get-url", "origin"]);
	} catch (error) {
		if (error instanceof GitError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	// Drop credentials, host, and all but a two-component repository path.
	const path =
		/^(?:https?|ssh|git):\/\/[^/]+\/([^?#]+)$/.exec(remote)?.[1] ??
		/^(?:[^@/:]+@)?[^/\\:\s]+:([^/][^?#]*)$/.exec(remote)?.[1];
	if (path === undefined) return null;
	const [owner, repo, ...rest] = path
		.replace(/\/$/, "")
		.replace(/\.git$/, "")
		.split("/");
	return !rest.length && owner && repo && SLUG.test(owner) && SLUG.test(repo) ? `${owner}/${repo}` : null;
}

/** Whether the justfile text declares the named recipe. Quoted text and comments cannot supply a header. */
export function declaresRecipe(text: string, recipe: string): boolean {
	// Recipe bodies are shell text, so an apostrophe there must not open a Just string.
	const bodyLine = /(?:[ \t]+[^\n]*|\r?)\n/y;
	const token =
		/("""[\s\S]*?"""|'''[\s\S]*?'''|```[\s\S]*?```|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`)|#[^\r\n]*|(\\\r?\n)|(\r?\n)|([^"'\x60#\\\r\n]+|[\s\S])/y;
	const source = `${text}\n`;
	let inBody = false;
	let line = "";
	for (let index = 0; index < source.length;) {
		if (inBody) {
			bodyLine.lastIndex = index;
			if (bodyLine.test(source)) {
				index = bodyLine.lastIndex;
				continue;
			}
			inBody = false;
		}
		token.lastIndex = index;
		const [, quoted, continued, newline, raw] = token.exec(source)!;
		index = token.lastIndex;
		if (!newline) {
			// A continuation separates tokens without ending the logical line.
			if (continued) line += " ";
			else line += quoted === undefined ? (raw ?? "") : "''";
			continue;
		}
		const header = /^@?([A-Za-z_][A-Za-z0-9_-]*)(?:[ \t]+[^:]*)?:(?!=)/.exec(line);
		if (header?.[1] === recipe) return true;
		inBody = header !== null;
		line = "";
	}
	return false;
}

function justRecipe(command: string[], cwd: string, env: NodeJS.ProcessEnv): string | null {
	const candidate = recipeWord(command);
	if (candidate === null) return null;
	const directory = candidate.worktree === undefined ? cwd : worktreePath(candidate.worktree, env);
	if (directory === null) return null;
	const file = findJustfile(directory);
	if (file === null) return null;
	// A checkout may put a FIFO or a device at this path. Inspect a regular file only, without executing Just.
	let fd: number | undefined;
	try {
		fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		return fstatSync(fd).isFile() && declaresRecipe(readFileSync(fd, "utf8"), candidate.recipe)
			? candidate.recipe
			: null;
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function findJustfile(cwd: string): string | null {
	for (let dir = cwd; ; dir = dirname(dir)) {
		const matches = readdirSync(dir).filter((name) => /^\.?justfile$/i.test(name));
		if (matches.length > 0) return matches.length === 1 ? join(dir, matches[0]!) : null;
		if (dirname(dir) === dir) return null;
	}
}

/** The gate context that can cross a keyed task's sanitized environment. */
export function gateContext(env: NodeJS.ProcessEnv): "ci" | "land" | undefined {
	if (env.QUEST_GATE_CONTEXT === "land" || env.QUEST_LAND_BASE || env.GITHUB_EVENT_NAME === "merge_group")
		return "land";
	if (env.QUEST_GATE_CONTEXT === "ci" || env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true")
		return "ci";
}

/** Identify a gate before its command can modify the working directory. */
export function gateSource(command: string[], cwd: string, env: NodeJS.ProcessEnv): GateSource & Partial<EnvSession> {
	const caller = hostCaller(env);
	return {
		...caller,
		context: gateContext(env) ?? (caller ? "agent" : "manual"),
		repository: repository(cwd),
		command: argvName(command, runs(env, cwd)),
		recipe: justRecipe(command, cwd, env),
		task: env.QUEST_RUN_TASK && TASK.test(env.QUEST_RUN_TASK) ? env.QUEST_RUN_TASK : null,
		crate: env.QUEST_CRATE && CRATE.test(env.QUEST_CRATE) ? env.QUEST_CRATE : null,
	};
}

/** The four per-task readings, leaving missing kernel counters explicitly null. */
export function unitMetrics(metrics: Partial<CommandMetrics>): UnitMetrics {
	return {
		cpuMs: metrics.cpuMs ?? null,
		peakMemBytes: metrics.peakMemBytes ?? null,
		ioReadBytes: metrics.ioReadBytes ?? null,
		ioWriteBytes: metrics.ioWriteBytes ?? null,
	};
}

/** Fill unavailable resource readings for the local gate log. */
export function commandMetrics(metrics: Partial<CommandMetrics>): CommandMetrics {
	return {
		...unitMetrics(metrics),
		cpuUserMs: metrics.cpuUserMs ?? null,
		cpuSystemMs: metrics.cpuSystemMs ?? null,
		cpuThrottledMs: metrics.cpuThrottledMs ?? null,
		peakSwapBytes: metrics.peakSwapBytes ?? null,
		oomKills: metrics.oomKills ?? null,
		memHighEvents: metrics.memHighEvents ?? null,
		ioReadOps: metrics.ioReadOps ?? null,
		ioWriteOps: metrics.ioWriteOps ?? null,
		psiCpuMs: metrics.psiCpuMs ?? null,
		psiMemMs: metrics.psiMemMs ?? null,
		psiIoMs: metrics.psiIoMs ?? null,
	};
}

/** Append to the private daily log while the caller holds host-metric consent. */
export function logHostRun(run: HostGateRun | AgentAdmitWait, now: number, env: NodeJS.ProcessEnv): void {
	appendLog(logDirectory("host-runs", env), run, now, "host run");
}
