// `quest implementer`: the running agent session's own writer, read from its transcript on this host, so a PR's
// `Implementer:` line names the effort the session really ran at. token-max prices the session for the pair with the
// most spend; the transcript gives the latest turn's pair, which wrote the newest commit.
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

/** The running session and the pairs that wrote it. */
export interface SessionWriter {
	harness: "claude" | "codex";
	session: string;
	/** The pair with the most spend so far, which the `Implementer:` line names. */
	spent: Pair;
	/**
	 * The pair the latest turn ran, which can differ from `spent` after a model or effort switch; null when that turn
	 * records no model or effort.
	 */
	latest: Pair | null;
}

export interface WriterDependencies {
	env: NodeJS.ProcessEnv;
	home: string;
	/** token-max's sessions on this host with a request since an instant, or null when it is not installed. */
	sessions: (since: Date) => Session[] | null;
}

/** What a transcript records of its turns. */
export interface Turns {
	/** Each turn's pair in order, null where the transcript names none. */
	turns: { model: string | null; effort: string | null }[];
	/** Whether a tool call running `quest implementer` is still waiting on its result. */
	calling: boolean;
}

/**
 * The running session's writer. Fails outside an agent session, without its transcript or token-max, when it cannot
 * tell which session is running, and when the session's spend records no model or effort.
 *
 * A Claude Code sub-agent's commands name its parent's session, and a session one harness starts inherits the other's
 * variable, so when the environment and its sub-agents name several sessions, the running one is the one whose
 * transcript holds this command's tool call, still waiting on its result.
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
	const read = candidates.map((session) => ({ session, ...readTurns(session.harness, session.files) }));
	const calling = read.filter((each) => each.calling);
	const own = read.length === 1 ? read[0]! : calling.length === 1 ? calling[0]! : null;
	if (!own)
		throw new Error(
			`cannot tell which of ${read.length} sessions is running: ${calling.length} of their transcripts hold a ` +
				"quest implementer call waiting on its result",
		);
	const { session } = own;
	const name = `${session.harness} session ${session.id}`;
	const top = session.models.reduce((a, b) => (b.cost > a.cost ? b : a), session.models[0]!);
	if (!top) throw new Error(`${name} has no priced requests`);
	if (top.model === null) throw new Error(`${name}'s most-spend requests record no model`);
	if (top.effort === null) throw new Error(`${name}'s most-spend requests record no effort`);
	const last = own.turns.at(-1);
	return {
		harness: session.harness as SessionWriter["harness"],
		session: session.id!,
		spent: { model: top.model, effort: top.effort },
		latest: last?.model && last.effort ? { model: last.model, effort: last.effort } : null,
	};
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

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const CALL = "quest implementer";
/**
 * The tools that run shell commands, whose calls can be this command's: an agent tool's prompt can name it too.
 * Codex runs commands through `exec`'s script or, before it, `exec_command` and `shell`.
 */
const CLAUDE_SHELLS = new Set(["Bash", "PowerShell"]);
const CODEX_SHELLS = new Set(["exec", "exec_command", "shell", "shell_command", "local_shell"]);

/**
 * The turns of a session's transcript files, read as token-max reads them: a Claude reply's model and its record's
 * `effort`, and a Codex turn's model and effort as its `turn_context` or the settings applied before it set them.
 * Unreadable lines are skipped, as token-max skips them.
 */
export function readTurns(harness: string, files: string[]): Turns {
	if (harness !== "claude" && harness !== "codex") throw new Error(`quest cannot read a ${harness} transcript`);
	const turns: Turns["turns"] = [];
	const open = new Set<string>();
	const context: { model: string | null; effort: string | null } = { model: null, effort: null };
	const markers =
		harness === "claude"
			? ['"assistant"', '"tool_result"']
			: ['"turn_context"', '"thread_settings_applied"', '"call_id"'];
	for (const path of files)
		eachLine(path, (line, complete) => {
			// Transcripts reach gigabytes, so only the lines that can hold a turn or a call are parsed.
			if (!markers.some((marker) => line.includes(marker))) return;
			const record = parseLine(path, line, complete, () => {});
			if (!record) return;
			if (harness === "claude") readClaude(record, turns, open);
			else readCodex(record, turns, open, context);
		});
	return { turns, calling: open.size > 0 };
}

function readClaude(record: Record<string, unknown>, turns: Turns["turns"], open: Set<string>): void {
	const message = record.message as { model?: unknown; content?: unknown } | undefined;
	const blocks = Array.isArray(message?.content) ? (message.content as Record<string, unknown>[]) : [];
	if (record.type === "user") {
		for (const block of blocks) if (block?.type === "tool_result") open.delete(String(block.tool_use_id));
		return;
	}
	if (record.type !== "assistant") return;
	const model = text(message?.model);
	// Claude Code writes its own notices, such as an API error, as replies from this placeholder model.
	if (model === "<synthetic>") return;
	turns.push({ model, effort: text(record.effort) });
	for (const block of blocks)
		if (
			block?.type === "tool_use" &&
			CLAUDE_SHELLS.has(String(block.name)) &&
			JSON.stringify(block.input ?? null).includes(CALL)
		)
			open.add(String(block.id));
}

function readCodex(
	record: Record<string, unknown>,
	turns: Turns["turns"],
	open: Set<string>,
	context: { model: string | null; effort: string | null },
): void {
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
	} else if (record.type === "event_msg" && payload.type === "thread_settings_applied") {
		const settings = payload.thread_settings as Record<string, unknown> | undefined;
		context.model = text(settings?.model) ?? context.model;
		context.effort = text(settings?.reasoning_effort) ?? context.effort;
	} else if (record.type === "turn_context") {
		const mode = (payload.collaboration_mode as { settings?: Record<string, unknown> } | undefined)?.settings;
		context.model = text(payload.model) ?? context.model;
		context.effort = text(payload.effort) ?? text(mode?.reasoning_effort) ?? context.effort;
		turns.push({ ...context });
	}
}
