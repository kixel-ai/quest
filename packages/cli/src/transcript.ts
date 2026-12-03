// What a session's own transcript on this host adds to its record: the quest skills it ran in order, which give its
// role, and how long each blocking question waited on a person. No prompt or reply text leaves this module.
import { claudeSkill, codexSkill, eachLine, parseLine } from "./messages";

type Interval = { start: number; end: number };

/** What a transcript says about its session. */
export interface TranscriptFacts {
	/** The `quest-*` skills it loaded in order, without the prefix's harness path, as `quest-start`. */
	skills: string[];
	/** Each blocking question, from when it was asked to when the person answered or dismissed it, epoch ms. */
	questions: Interval[];
	/** Turns with both a prompt or start event and a matching completion, epoch ms. */
	turns: Interval[];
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
	const facts: TranscriptFacts = { skills: [], questions: [], turns: [] };
	for (const path of files) {
		if (harness === "claude") readClaude(path, facts);
		else if (harness === "codex") readCodex(path, facts);
		else throw new Error(`quest cannot read a ${harness} transcript`);
	}
	facts.questions.sort((a, b) => a.start - b.start);
	facts.turns.sort((a, b) => a.start - b.start);
	return facts;
}

const addQuestSkill = (facts: TranscriptFacts, skill: string | null) => {
	if (skill?.startsWith("quest-")) facts.skills.push(skill);
};

function readClaude(path: string, facts: TranscriptFacts): void {
	const asked = new Map<string, number>();
	let turn: number | undefined;
	eachLine(path, (line, complete) => {
		const ask = line.includes('"AskUserQuestion"');
		const user = /"type"\s*:\s*"user"/.test(line);
		const stop = line.includes('"stop_hook_summary"');
		const prior = ask || line.includes("Base directory for this skill") || line.includes('"tool_use_id"');
		if (!user && !stop && !prior) return;
		const record = parseLine(
			path,
			line,
			complete,
			prior
				? undefined
				: () => {
						turn = undefined;
					},
		);
		if (!record) return;
		if (
			record.type === "system" &&
			record.subtype === "stop_hook_summary" &&
			record.preventedContinuation === false
		) {
			completeTurn(facts, turn, timestamp(record));
			turn = undefined;
			return;
		}
		// A sub-agent's own file marks every record a sidechain, so only the file tells whose it is.
		const isMeta = { ...record, isSidechain: undefined };
		addQuestSkill(facts, claudeSkill(isMeta));
		const content = (record.message as { content?: unknown } | undefined)?.content;
		if (record.type === "user" && !record.isMeta && !record.isCompactSummary && !record.isVisibleInTranscriptOnly) {
			if (
				typeof content === "string" ||
				(Array.isArray(content) && content.length && content.every((b) => b?.type !== "tool_result"))
			) {
				const first = typeof content === "string" ? content : content[0]?.text;
				turn =
					typeof first === "string" && first.startsWith("[Request interrupted by user")
						? undefined
						: timestamp(record);
			}
		}
		if (!Array.isArray(content)) return;
		for (const block of content as Record<string, unknown>[]) {
			if (record.type === "assistant" && block?.type === "tool_use" && block.name === "AskUserQuestion")
				asked.set(String(block.id), time(record, path));
			else if (record.type === "user" && block?.type === "tool_result") {
				const start = asked.get(String(block.tool_use_id));
				if (start === undefined) continue;
				asked.delete(String(block.tool_use_id));
				facts.questions.push({ start, end: time(record, path) });
			}
		}
	});
}

function readCodex(path: string, facts: TranscriptFacts): void {
	const asked = new Map<string, number>();
	const started = new Map<string, number>();
	eachLine(path, (line, complete) => {
		const call = /"call_id"\s*:\s*"([^"]+)"/.exec(line)?.[1];
		const prior =
			line.includes("request_user_input") || line.includes('"skills"') || (call !== undefined && asked.has(call));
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
		if (record.type !== "response_item") return;
		if (item.type === "function_call" && item.name === "request_user_input") {
			asked.set(String(item.call_id), time(record, path));
			return;
		}
		if (item.type === "function_call_output" && item.call_id !== undefined) {
			const start = asked.get(String(item.call_id));
			if (start === undefined || item.output === undefined) return;
			asked.delete(String(item.call_id));
			facts.questions.push({ start, end: time(record, path) });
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
		});
	});
}

function completeTurn(facts: TranscriptFacts, start: number | undefined, end: number | undefined): void {
	if (start !== undefined && end !== undefined && end > start) facts.turns.push({ start, end });
}
