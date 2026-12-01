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
	/** The pair the latest turn ran, which can differ from `spent` after a model or effort switch. */
	latest: Pair;
}

export interface WriterDependencies {
	env: NodeJS.ProcessEnv;
	home: string;
	/** token-max's sessions on this host with a request since an instant, or null when it is not installed. */
	sessions: (since: Date) => Session[] | null;
}

/** A transcript's first record time and each turn's pair in order, null where the transcript names none. */
export interface Turns {
	first: number;
	turns: { model: string | null; effort: string | null }[];
}

/**
 * The running session's writer. Fails outside an agent session, when its transcript is missing, when a sub-agent of
 * it is the one running (its commands carry the parent's ID), or when the transcript names no model or effort.
 */
export function sessionWriter(deps: WriterDependencies): SessionWriter {
	const named = envSessions(deps.env);
	if (named.length === 0)
		throw new Error("not in an agent session: neither CLAUDE_CODE_SESSION_ID nor CODEX_THREAD_ID is set");
	const read = named.map((each) => {
		const path = transcriptPath(deps, each);
		return { ...each, path, turns: readTurns(each.harness, path) };
	});
	const since = new Date(Math.min(...read.map((each) => each.turns.first)));
	const sessions = deps.sessions(since);
	if (sessions === null)
		throw new Error(
			"token-max is not installed, so quest cannot price the session; install it with `cargo install --locked token-max`",
		);
	const priced = read.map((each) => {
		const found = sessions.find((s) => s.host === null && s.harness === each.harness && s.id === each.session);
		if (!found)
			throw new Error(`token-max lists no ${each.harness} session ${each.session} since ${since.toISOString()}`);
		return { ...each, priced: found };
	});
	// A session another harness started inherits its parent's variable; the parent waits on the child, so the one
	// that made the newest request is running this command.
	const own = priced.reduce((a, b) => (b.priced.end > a.priced.end ? b : a));
	const child = sessions.find((s) => s.parent === own.session && s.harness === own.harness && s.end > own.priced.end);
	if (child)
		throw new Error(
			`${own.harness} session ${own.session} has a sub-agent, ${child.id}, that made a newer request, and a ` +
				"sub-agent's commands name its parent's session, so quest cannot tell which one is running",
		);
	const top = own.priced.models.reduce((a, b) => (b.cost > a.cost ? b : a), own.priced.models[0]!);
	if (!top) throw new Error(`${own.harness} session ${own.session} has no priced requests`);
	const spent = pair(top, `${own.harness} session ${own.session}'s most-spend requests`);
	const last = own.turns.turns.at(-1);
	if (!last) throw new Error(`${own.path} records no turn`);
	const latest = pair(last, `${own.path}'s latest turn`);
	return { harness: own.harness as SessionWriter["harness"], session: own.session, spent, latest };
}

const pair = (from: { model: string | null; effort: string | null }, what: string): Pair => {
	if (from.model === null) throw new Error(`${what}: no model recorded`);
	if (from.effort === null) throw new Error(`${what}: no effort recorded`);
	return { model: from.model, effort: from.effort };
};

/** The `Implementer:` line naming the session's most-spend pair, as a PR's `## Models` record takes it. */
export function implementerLine(writer: SessionWriter): string {
	return `Implementer: ${HARNESSES[writer.harness]}, ${writer.spent.model}, ${writer.spent.effort}`;
}

/** The session's transcript file on this host. */
function transcriptPath(deps: WriterDependencies, named: EnvSession): string {
	if (named.harness === "claude") {
		const path = claudeLogs(deps).get(named.session);
		if (path) return path;
	} else {
		const codex = deps.env.CODEX_HOME || join(deps.home, ".codex");
		for (const dir of ["sessions", "archived_sessions"]) {
			const path = findRollout(join(codex, dir), `-${named.session}.jsonl`);
			if (path) return path;
		}
	}
	throw new Error(`no transcript of ${named.harness} session ${named.session} on this host`);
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

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * The turns of a transcript, read as token-max reads them: a Claude reply's model and its record's `effort`, and a
 * Codex turn's model and effort as its `turn_context` or the settings applied before it set them.
 */
export function readTurns(harness: string, path: string): Turns {
	let first: number | null = null;
	const turns: Turns["turns"] = [];
	const context: { model: string | null; effort: string | null } = { model: null, effort: null };
	const markers = harness === "claude" ? ['"assistant"'] : ['"turn_context"', '"thread_settings_applied"'];
	eachLine(path, (line, complete) => {
		// Transcripts reach gigabytes, so only the lines that can hold a turn, and the first, are parsed.
		if (first !== null && !markers.some((marker) => line.includes(marker))) return;
		const record = parseLine(path, line, complete);
		if (!record) return;
		if (first === null && typeof record.timestamp === "string") {
			const at = Date.parse(record.timestamp);
			if (!Number.isNaN(at)) first = at;
		}
		if (harness === "claude") {
			if (record.type !== "assistant" || record.isSidechain === true) return;
			const model = text((record.message as Record<string, unknown> | undefined)?.model);
			// Claude Code writes its own notices, such as an API error, as replies from this placeholder model.
			if (model === "<synthetic>") return;
			turns.push({ model, effort: text(record.effort) });
			return;
		}
		if (harness !== "codex") throw new Error(`quest cannot read a ${harness} transcript`);
		const payload = record.payload as Record<string, unknown> | undefined;
		if (!payload) return;
		if (record.type === "event_msg" && payload.type === "thread_settings_applied") {
			const settings = payload.thread_settings as Record<string, unknown> | undefined;
			context.model = text(settings?.model) ?? context.model;
			context.effort = text(settings?.reasoning_effort) ?? context.effort;
		} else if (record.type === "turn_context") {
			const mode = (payload.collaboration_mode as { settings?: Record<string, unknown> } | undefined)?.settings;
			context.model = text(payload.model) ?? context.model;
			context.effort = text(payload.effort) ?? text(mode?.reasoning_effort) ?? context.effort;
			turns.push({ ...context });
		}
	});
	if (first === null) throw new Error(`${path} has no timestamped record`);
	return { first, turns };
}
