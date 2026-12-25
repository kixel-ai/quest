// `quest implementer`: the running agent session's own writer, read from its transcript on this host, so a PR's
// `Implementer:` line names the effort the session really ran at. token-max prices the session for the pair with the
// most spend.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HarnessName } from "../review/harness";
import { HARNESSES } from "../review/record";
import { readRouting } from "../review/routing";
import { type EnvSession, envSession } from "../sys/session";
import { claudeLogs, eachLine, parseLine } from "./session-logs";
import { type Session, TOKEN_MAX_SESSION_INSTALL } from "./sessions";

/** One model at one effort. */
interface Pair {
	model: string;
	effort: string;
}

/** The running session and the pair that wrote it. */
interface SessionWriter {
	harness: HarnessName;
	session: string;
	/** The pair with the most spend so far, which the `Implementer:` line names. */
	spent: Pair;
}

/** A session whose transcript quest reads on this host. */
export type TranscriptSession = EnvSession & { harness: "claude" | "codex" };

interface WriterDependencies {
	env: NodeJS.ProcessEnv;
	home: string;
	/** token-max's export of one session on this host with a request since an instant, or null when it is not installed. */
	sessions: (since: Date, only: TranscriptSession) => Session[] | null;
}

/**
 * The session running this command, as a trusted source names it: the Claude Code session or sub-agent ID quest's
 * PreToolUse hook appends to the call as `--claude-session` (`claude`), which Bash cannot otherwise tell from its
 * parent's, else the Codex thread `CODEX_THREAD_ID` names when no Claude Code session is set. Null outside an agent
 * session. Fails in a Claude Code session whose hook named none: it cannot tell a sub-agent from its parent, nor,
 * with `CODEX_THREAD_ID` also set, a Claude Code worker a Codex thread started from a Codex thread a Claude Code
 * session started, since each inherits the other's variable.
 */
export function invokingSession(env: NodeJS.ProcessEnv, claude: string | undefined): TranscriptSession | null {
	if (claude) return { harness: "claude", session: claude };
	if (envSession(env, "claude"))
		throw new Error(
			[
				"quest's hook did not name this Claude Code session, which this command cannot tell from a sub-agent's or a Codex thread's. The hook appends --claude-session only when:",
				"- the call is written in the Bash command itself, not inside an sh -c script or a script file, as in `quest implementer`;",
				"- quest setup installed quest's PreToolUse hook in this Claude Code (run quest setup, then start a new session);",
				"- the harness passes the hook's updated Bash input through (a harness that drops it needs fixing there).",
			].join("\n"),
		);
	const thread = envSession(env, "codex");
	return thread === undefined ? null : { harness: "codex", session: thread };
}

/**
 * The running session's writer, `named` by {@link invokingSession}, else the routed entry of the Antigravity
 * conversation `ANTIGRAVITY_CONVERSATION_ID` names. Fails when no session is
 * named, without its transcript, routing, or token-max, and when the session's spend records no model or effort.
 */
export function sessionWriter(named: TranscriptSession | null, deps: WriterDependencies): SessionWriter {
	if (named === null) {
		const conversation = envSession(deps.env, "agy");
		if (!conversation)
			throw new Error(
				"not in an agent session: none of CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, or ANTIGRAVITY_CONVERSATION_ID is set",
			);
		const routing = readRouting(deps.env, "agy", conversation);
		if (!routing) throw new Error(`no routing recorded on this host for agy conversation ${conversation}`);
		return {
			harness: "agy",
			session: conversation,
			spent: { model: routing.picked.model, effort: routing.picked.effort },
		};
	}
	const name = `${named.harness} session ${named.session}`;
	const path = transcriptPath(deps, named);
	if (!path) throw new Error(`no transcript on this host of ${name}`);
	const since = new Date(firstTime(path));
	const sessions = deps.sessions(since, named);
	if (sessions === null)
		throw new Error(
			`token-max is not installed, so quest cannot price the session; install ${TOKEN_MAX_SESSION_INSTALL}`,
		);
	const session = sessions.find((s) => s.host === null && s.harness === named.harness && s.id === named.session);
	if (!session) throw new Error(`token-max lists no ${name} since ${since.toISOString()}`);
	const top = session.models.reduce((a, b) => (b.cost > a.cost ? b : a), session.models[0]!);
	if (!top) throw new Error(`${name} has no priced requests`);
	if (top.model === null) throw new Error(`${name}'s most-spend requests record no model`);
	if (top.effort === null) throw new Error(`${name}'s most-spend requests record no effort`);
	return {
		harness: named.harness,
		session: named.session,
		spent: { model: top.model, effort: top.effort },
	};
}

/** The `Implementer:` line naming the session's most-spend pair, as a PR's `## Models` record takes it. */
export function implementerLine(writer: SessionWriter): string {
	return `Implementer: ${HARNESSES[writer.harness]}, ${writer.spent.model}, ${writer.spent.effort}`;
}

/** The session's transcript file on this host, or null when it has none. */
function transcriptPath(deps: { env: NodeJS.ProcessEnv; home: string }, named: TranscriptSession): string | null {
	if (named.harness === "claude") return claudeLogs(deps).get(named.session) ?? subagentLog(deps, named.session);
	const codex = deps.env.CODEX_HOME || join(deps.home, ".codex");
	for (const dir of ["sessions", "archived_sessions"]) {
		const path = findRollout(join(codex, dir), `-${named.session}.jsonl`);
		if (path) return path;
	}
	return null;
}

/** A Claude Code sub-agent's transcript, `<project>/<parent>/subagents/agent-<id>.jsonl`, or null. */
function subagentLog(deps: { env: NodeJS.ProcessEnv; home: string }, id: string): string | null {
	const file = `agent-${id}.jsonl`;
	for (const log of claudeLogs(deps).values()) {
		const path = join(log.slice(0, -".jsonl".length), "subagents", file);
		if (existsSync(path)) return path;
	}
	return null;
}

function findRollout(dir: string, suffix: string): string | null {
	if (!existsSync(dir)) return null;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			const found = findRollout(path, suffix);
			if (found) return found;
		} else if (entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) return path;
	}
	return null;
}

/** The time of a transcript's first timestamped record. */
function firstTime(path: string): number {
	let first: number | null = null;
	eachLine(path, (line, complete) => {
		const record = parseLine(path, line, complete, () => {});
		const at = typeof record?.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
		if (Number.isNaN(at)) return true;
		first = at;
		return false;
	});
	if (first === null) throw new Error(`${path} has no timestamped record`);
	return first;
}
