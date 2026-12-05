// `quest implementer`: the running agent session's own writer, read from its transcript on this host, so a PR's
// `Implementer:` line names the effort the session really ran at. token-max prices the session for the pair with the
// most spend.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { claudeLogs, eachLine, parseLine } from "./messages";
import { HARNESSES } from "./review-record";
import type { Session } from "./usage";
import { type EnvSession, envSessions } from "./waits";

/** One model at one effort. */
export interface Pair {
	model: string;
	effort: string;
}

/** The running session and the pair that wrote it. */
export interface SessionWriter {
	harness: "claude" | "codex";
	session: string;
	/** The pair with the most spend so far, which the `Implementer:` line names. */
	spent: Pair;
}

export interface WriterDependencies {
	env: NodeJS.ProcessEnv;
	home: string;
	/** token-max's sessions on this host with a request since an instant, or null when it is not installed. */
	sessions: (since: Date) => Session[] | null;
	/** The calling Claude Code agent's own session or sub-agent ID, as Quest's PreToolUse hook supplies it. */
	claudeSession?: string;
}

/**
 * The running session's writer. Fails outside an agent session, without its transcript or token-max, when it cannot
 * tell which session is running, and when the session's spend records no model or effort.
 *
 * A Claude Code sub-agent's commands name its parent's session, and a session one harness starts inherits the other's
 * variable, so when the environment and its sub-agents name several sessions, the running one is the one the hook's
 * `claudeSession` names, else the one whose transcript holds this command's tool call, still waiting on its result.
 * Concurrent sibling sub-agents can both be waiting, so only the hook's ID tells them apart.
 */
export function sessionWriter(deps: WriterDependencies): SessionWriter {
	const named = envSessions(deps.env);
	if (named.length === 0)
		throw new Error("not in an agent session: neither CLAUDE_CODE_SESSION_ID nor CODEX_THREAD_ID is set");
	// An inherited variable can name a session with no transcript here, which cannot be the one running this.
	const located = named.flatMap((each) => {
		const path = transcriptPath(deps, each);
		return path ? [{ ...each, first: firstTime(path) }] : [];
	});
	if (located.length === 0)
		throw new Error(
			`no transcript on this host of ${named.map((n) => `${n.harness} session ${n.session}`).join(" or ")}`,
		);
	const since = new Date(Math.min(...located.map((each) => each.first)));
	const sessions = deps.sessions(since);
	if (sessions === null)
		throw new Error(
			"token-max is not installed, so quest cannot price the session; install it with `cargo install --locked token-max`",
		);
	const here = sessions.filter((s) => s.host === null);
	const candidates = located.flatMap((each) => {
		const own = here.find((s) => s.harness === each.harness && s.id === each.session);
		if (!own)
			throw new Error(`token-max lists no ${each.harness} session ${each.session} since ${since.toISOString()}`);
		// Only Claude Code's sub-agents run under their parent's ID; Codex gives each thread its own.
		const children =
			each.harness === "claude" ? here.filter((s) => s.harness === "claude" && s.parent === each.session) : [];
		return [own, ...children];
	});
	const session =
		deps.claudeSession === undefined ? waitingSession(candidates) : namedSession(candidates, deps.claudeSession);
	const name = `${session.harness} session ${session.id}`;
	const top = session.models.reduce((a, b) => (b.cost > a.cost ? b : a), session.models[0]!);
	if (!top) throw new Error(`${name} has no priced requests`);
	if (top.model === null) throw new Error(`${name}'s most-spend requests record no model`);
	if (top.effort === null) throw new Error(`${name}'s most-spend requests record no effort`);
	return {
		harness: session.harness as SessionWriter["harness"],
		session: session.id!,
		spent: { model: top.model, effort: top.effort },
	};
}

/** The candidate the hook's ID names, which must be the environment's Claude Code session or one of its sub-agents. */
function namedSession(candidates: Session[], id: string): Session {
	const own = candidates.find((s) => s.harness === "claude" && s.id === id);
	if (!own) throw new Error(`claude session ${id} is neither the environment's session nor one of its sub-agents`);
	return own;
}

/** The only candidate, else the only one whose transcript holds a `quest implementer` call waiting on its result. */
function waitingSession(candidates: Session[]): Session {
	if (candidates.length === 1) return candidates[0]!;
	const waiting = candidates.filter((session) => calling(session.harness, session.files));
	if (waiting.length !== 1)
		throw new Error(
			`cannot tell which of ${candidates.length} sessions is running: ${waiting.length} of their transcripts hold a ` +
				"quest implementer call waiting on its result; run it as a standalone Bash call with `quest setup`'s hook " +
				"installed, which names the calling agent",
		);
	return waiting[0]!;
}

/** The `Implementer:` line naming the session's most-spend pair, as a PR's `## Models` record takes it. */
export function implementerLine(writer: SessionWriter): string {
	return `Implementer: ${HARNESSES[writer.harness]}, ${writer.spent.model}, ${writer.spent.effort}`;
}

/** The session's transcript file on this host, or null when it has none. */
function transcriptPath(deps: WriterDependencies, named: EnvSession): string | null {
	if (named.harness === "claude") return claudeLogs(deps).get(named.session) ?? null;
	const codex = deps.env.CODEX_HOME || join(deps.home, ".codex");
	for (const dir of ["sessions", "archived_sessions"]) {
		const path = findRollout(join(codex, dir), `-${named.session}.jsonl`);
		if (path) return path;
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

const CALL = "quest implementer";
/**
 * The tools that run shell commands, whose calls can be this command's: an agent tool's prompt can name it too.
 * Codex runs commands through `exec`'s script or, before it, `exec_command` and `shell`.
 */
const CLAUDE_SHELLS = new Set(["Bash", "PowerShell"]);
const CODEX_SHELLS = new Set(["exec", "exec_command", "shell", "shell_command", "local_shell"]);

/**
 * Whether a session's transcript files hold a tool call running `quest implementer` still waiting on its result.
 * Unreadable lines are skipped, as token-max skips them.
 */
function calling(harness: string, files: string[]): boolean {
	if (harness !== "claude" && harness !== "codex") throw new Error(`quest cannot read a ${harness} transcript`);
	const open = new Set<string>();
	const markers = harness === "claude" ? ['"assistant"', '"tool_result"'] : ['"call_id"'];
	for (const path of files)
		eachLine(path, (line, complete) => {
			// Transcripts reach gigabytes, so only the lines that can hold a call are parsed.
			if (!markers.some((marker) => line.includes(marker))) return;
			const record = parseLine(path, line, complete, () => {});
			if (!record) return;
			if (harness === "claude") readClaude(record, open);
			else readCodex(record, open);
		});
	return open.size > 0;
}

function readClaude(record: Record<string, unknown>, open: Set<string>): void {
	const message = record.message as { content?: unknown } | undefined;
	const blocks = Array.isArray(message?.content) ? (message.content as Record<string, unknown>[]) : [];
	if (record.type === "user") {
		for (const block of blocks) if (block?.type === "tool_result") open.delete(String(block.tool_use_id));
		return;
	}
	if (record.type !== "assistant") return;
	for (const block of blocks)
		if (
			block?.type === "tool_use" &&
			CLAUDE_SHELLS.has(String(block.name)) &&
			JSON.stringify(block.input ?? null).includes(CALL)
		)
			open.add(String(block.id));
}

function readCodex(record: Record<string, unknown>, open: Set<string>): void {
	const payload = record.payload as Record<string, unknown> | undefined;
	if (!payload) return;
	if (record.type === "response_item" && payload.call_id !== undefined) {
		const id = String(payload.call_id);
		if (String(payload.type).endsWith("_output")) open.delete(id);
		else if (
			CODEX_SHELLS.has(String(payload.name ?? payload.type).replace(/_call$/, "")) &&
			JSON.stringify(payload.arguments ?? payload.input ?? payload.action ?? null).includes(CALL)
		)
			open.add(id);
	}
}
