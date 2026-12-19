import { codexCall, FORK_COPY } from "./posted";
import { simpleCommands, unwrap } from "@kixel-ai/quest-core/core";
// What a session's own transcript on this host adds to its record: the quest skills it ran in order, which give its
// role, along with turn and question timings. No prompt or reply text leaves this module.
import { CODEX_ASK, claudeSkill, codexReplies, codexSkill, eachLine, parseLine } from "./transcript-parse";

type Interval = { start: number; end: number };

/** What a transcript says about its session. */
export interface TranscriptFacts {
	/** The `quest-*` skills it loaded in order, without the prefix's harness path, as `quest-start`. */
	skills: string[];
	/** Each question from ask to answer or dismissal, epoch ms. Only blocking questions are timed waits. */
	questions: (Interval & { blocking: boolean })[];
	/** Turns with both a prompt or start event and a matching completion, epoch ms. */
	turns: Interval[];
	/** Whether the session delegated work to a child via `delegate_task`. */
	delegated: boolean;
	/** PR numbers or URLs named by explicit quest commands. */
	prRefs: string[];
	/** Workflow commands are weaker role evidence than loaded skills. */
	commands: ("start" | "iterate" | "review" | "ready")[];
}

const timestamp = (record: Record<string, unknown>): number | undefined => {
	const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
	return Number.isNaN(at) ? undefined : at;
};

const time = (record: Record<string, unknown>, path: string): number => {
	const at = timestamp(record);
	if (at === undefined) throw new Error(`${path} has a record without a timestamp`);
	return at;
};

/**
 * The facts of the session whose transcript files token-max listed. A question still open at the end of the
 * transcript has no wait yet; the next record, sent when the session stops again, holds it.
 */
export function transcriptFacts(harness: string, files: string[]): TranscriptFacts {
	const facts: TranscriptFacts = { prRefs: [], commands: [], skills: [], questions: [], turns: [], delegated: false };
	for (const path of files) {
		if (harness === "claude") readClaude(path, facts);
		else if (harness === "codex") readCodex(path, facts);
		else if (harness === "agy") readAgy(path, facts);
		else throw new Error(`quest cannot read a ${harness} transcript`);
	}
	facts.questions.sort((a, b) => a.start - b.start);
	facts.turns.sort((a, b) => a.start - b.start);
	return facts;
}

const isDelegateTool = (name: unknown): boolean =>
	typeof name === "string" &&
	(name === "delegate_task" || name.endsWith("__delegate_task") || name.endsWith("_delegate_task"));

const addQuestSkill = (facts: TranscriptFacts, skill: string | null) => {
	if (skill?.startsWith("quest-")) facts.skills.push(skill);
};

function addQuestCommand(facts: TranscriptFacts, [action, ...args]: string[]) {
	if (args.some((arg) => arg === "-h" || arg === "--help" || arg === "--release")) return;
	let ref: string | undefined = args[0];
	if (action === "skill" && ref && /^[a-z][a-z0-9-]*$/.test(ref)) addQuestSkill(facts, `quest-${ref}`);
	if (action === "start" || action === "review") facts.commands.push(action);
	if (action === "review") {
		const flag = args.indexOf("--pr");
		ref = flag < 0 ? args.find((a) => a.startsWith("--pr="))?.slice(5) : args[flag + 1];
	} else if (action !== "iterate" && action !== "ready") return;
	if (!ref || !/^(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/)?[1-9]\d*$/i.test(ref)) return;
	facts.prRefs.push(ref.toLowerCase());
	if (action !== "review") facts.commands.push(action);
}

function readClaude(path: string, facts: TranscriptFacts): void {
	const asked = new Map<string, number>();
	let turn: number | undefined;
	let stopBlocked = false;
	eachLine(path, (line, complete) => {
		const ask = line.includes('"AskUserQuestion"');
		const delegate = line.includes("delegate_task");
		const user = /"type"\s*:\s*"user"/.test(line);
		const stop = line.includes('"stop_hook_summary"');
		const prior =
			ask || delegate || line.includes("Base directory for this skill") || line.includes('"tool_use_id"');
		if (!user && !stop && !prior) return;
		const record = parseLine(
			path,
			line,
			complete,
			prior
				? undefined
				: () => {
						turn = undefined;
						stopBlocked = false;
					},
		);
		if (!record) return;
		if (record.type === "system" && record.subtype === "stop_hook_summary") {
			if (!stopBlocked) {
				completeTurn(facts, turn, timestamp(record));
				turn = undefined;
			}
			stopBlocked = false;
			return;
		}
		// A sub-agent's own file marks every record a sidechain, so only the file tells whose it is.
		const isMeta = { ...record, isSidechain: undefined };
		addQuestSkill(facts, claudeSkill(isMeta));
		const content = (record.message as { content?: unknown } | undefined)?.content;
		// Claude emits this user message before the blocked stop's summary, whose preventedContinuation can be false.
		if (
			record.type === "user" &&
			record.isMeta &&
			typeof content === "string" &&
			content.startsWith("Stop hook feedback")
		)
			stopBlocked = true;
		if (
			record.type === "user" &&
			!record.isMeta &&
			!record.isCompactSummary &&
			!record.isVisibleInTranscriptOnly &&
			!record.queueTranscriptOnly
		) {
			if (
				typeof content === "string" ||
				(Array.isArray(content) && content.length && content.every((b) => b?.type !== "tool_result"))
			) {
				const first = typeof content === "string" ? content : content[0]?.text;
				// A new prompt after a missing stop starts a new interval. Queue-only entries never start one.
				turn =
					record.interruptedByShutdown ||
					(typeof first === "string" && first.startsWith("[Request interrupted by user"))
						? undefined
						: timestamp(record);
				stopBlocked = false;
			}
		}
		if (!Array.isArray(content)) return;
		for (const block of content as Record<string, unknown>[]) {
			if (record.type === "assistant" && block?.type === "tool_use" && block.name === "AskUserQuestion")
				asked.set(String(block.id), time(record, path));
			else if (record.type === "assistant" && block?.type === "tool_use" && isDelegateTool(block.name))
				facts.delegated = true;
			else if (record.type === "user" && block?.type === "tool_result") {
				const start = asked.get(String(block.tool_use_id));
				if (start === undefined) continue;
				asked.delete(String(block.tool_use_id));
				facts.questions.push({ start, end: time(record, path), blocking: true });
			}
		}
	});
}

function readCodex(path: string, facts: TranscriptFacts): void {
	const asked = new Map<string, { start: number; blocking: boolean }>();
	const started = new Map<string, number>();
	let copiedUntil = 0;
	eachLine(path, (line, complete) => {
		const call = /"call_id"\s*:\s*"([^"]+)"/.exec(line)?.[1];
		const prior =
			line.includes("request_user_input") ||
			line.includes("send_user_message_question_reply") ||
			line.includes("delegate_task") ||
			line.includes('"skills"') ||
			line.includes('"forked_from_id"') ||
			/"name"\s*:\s*"(?:exec|exec_command|shell)"/.test(line) ||
			(call !== undefined && asked.get(call)?.blocking);
		if (
			!prior &&
			!line.includes('"task_started"') &&
			!line.includes('"task_complete"') &&
			!line.includes('"turn_aborted"')
		)
			return;
		const record = parseLine(
			path,
			line,
			complete,
			prior
				? undefined
				: () => {
						started.clear();
					},
		);
		const item = record?.payload as Record<string, unknown> | undefined;
		if (!record || !item) return;
		if (record.type === "event_msg" && typeof item.turn_id === "string") {
			if (item.type === "task_started") {
				const start = timestamp(record);
				if (start !== undefined) started.set(item.turn_id, start);
			} else if (item.type === "task_complete" || item.type === "turn_aborted") {
				const start = started.get(item.turn_id);
				completeTurn(facts, start, timestamp(record));
				started.delete(item.turn_id);
			}
			return;
		}
		if (record.type === "session_meta" && typeof item.forked_from_id === "string")
			copiedUntil = time(record, path) + FORK_COPY;
		if (record.type !== "response_item") return;
		if ((item.type === "function_call" || item.type === "custom_tool_call") && isDelegateTool(item.name)) {
			facts.delegated = true;
			return;
		}
		if (
			(item.type === "function_call" || item.type === "custom_tool_call") &&
			(item.name === "exec" || item.name === "exec_command" || item.name === "shell")
		) {
			if (copiedUntil && (timestamp(record) ?? 0) < copiedUntil) return;
			for (const command of codexCall(item).commands) {
				if (!command.includes("quest")) continue;
				for (const { argv } of simpleCommands(command))
					unwrap(argv, { quest: (args) => addQuestCommand(facts, args) });
			}
			return;
		}
		if (item.type === "function_call" && CODEX_ASK.has(item.name as string)) {
			asked.set(String(item.call_id), {
				start: time(record, path),
				blocking: item.name === "request_user_input",
			});
			return;
		}
		if (item.type === "function_call_output" && item.call_id !== undefined) {
			const question = asked.get(String(item.call_id));
			if (!question?.blocking || item.output === undefined) return;
			asked.delete(String(item.call_id));
			facts.questions.push({ ...question, end: time(record, path) });
			return;
		}
		if (item.role !== "user" || !Array.isArray(item.content)) return;
		const sources = (
			(item.internal_chat_message_metadata_passthrough as Record<string, unknown> | undefined)
				?.content_item_metadata as unknown[] | undefined
		)?.map((each) => (each as { provenance?: { type?: unknown } } | null)?.provenance?.type);
		(item.content as Record<string, unknown>[]).forEach((part, i) => {
			if (typeof part?.text !== "string") return;
			if (sources?.[i] === "skills") addQuestSkill(facts, codexSkill(part.text));
			const replies = codexReplies(path, part.text);
			if (!replies) return;
			for (const call of new Set(replies.map((reply) => reply.call))) {
				const question = asked.get(call);
				if (question && !question.blocking) facts.questions.push({ ...question, end: time(record, path) });
			}
		});
	});
}

function completeTurn(facts: TranscriptFacts, start: number | undefined, end: number | undefined): void {
	if (start !== undefined && end !== undefined && end > start) facts.turns.push({ start, end });
}

const AGY_SKILL_COMMAND = /\bquest\s+skill\s+([a-z][a-z0-9-]*)\b/;

/** Unwrap a JSON-quoted argument value as Antigravity writes in `transcript.jsonl`, or keep a plain string as-is. */
function unwrapAgyArg(value: unknown): string | null {
	if (typeof value !== "string") return null;
	if (value.startsWith('"') && value.endsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(value);
			if (typeof parsed === "string") return parsed;
		} catch {}
	}
	return value;
}

/**
 * Antigravity exports each conversation step as a JSONL record in `transcript.jsonl`, with `tool_calls` on
 * `PLANNER_RESPONSE` rows. Extract loaded `quest skill <name>` commands and `delegate_task` invocations for role
 * classification; turn and wait timings stay unknown.
 */
function readAgy(path: string, facts: TranscriptFacts): void {
	eachLine(path, (line, complete) => {
		if (!line.includes('"tool_calls"') || (!line.includes("quest skill") && !line.includes("delegate_task")))
			return;
		const record = parseLine(path, line, complete);
		const calls = record?.tool_calls;
		if (!Array.isArray(calls)) return;
		for (const call of calls as Record<string, unknown>[]) {
			if (isDelegateTool(call?.name)) {
				facts.delegated = true;
				continue;
			}
			if (call?.name === "run_command" && call.args && typeof call.args === "object") {
				const cmd = unwrapAgyArg((call.args as Record<string, unknown>).CommandLine);
				const skill = cmd ? AGY_SKILL_COMMAND.exec(cmd)?.[1] : undefined;
				if (skill) addQuestSkill(facts, `quest-${skill}`);
			}
		}
	});
}
