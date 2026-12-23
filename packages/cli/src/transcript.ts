import { simpleCommands, unwrap } from "@kixel-ai/quest-core";
import { codexCall, FORK_COPY } from "./posted";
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
	/**
	 * Turns from a prompt or start event to its completion, epoch ms. A turn with no recorded completion, as in a
	 * Claude sub-agent, a headless run, or a killed process, ends at its last recorded activity.
	 */
	turns: Interval[];
	/** Whether the session delegated work to a child via `delegate_task`. */
	delegated: boolean;
	/** PR numbers or URLs named by explicit quest commands. */
	prRefs: string[];
	/** Workflow commands are weaker role evidence than loaded skills. */
	commands: ("start" | "iterate" | "review" | "ready")[];
	/** Responses that only polled a background command and saw nothing new, and their input tokens, cache reads included. */
	emptyPolls?: { turns: number; tokens: number };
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
export function transcriptFacts(harness: string, files: string[], window?: UsageWindow): TranscriptFacts {
	const facts: TranscriptFacts = { prRefs: [], commands: [], skills: [], questions: [], turns: [], delegated: false };
	const charged = new Set<string>();
	for (const path of files) {
		if (harness === "claude") readClaude(path, facts, charged, window);
		else if (harness === "codex") readCodex(path, facts, charged, window);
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
	} else if (action === "iterate") {
		// Another session continues the PR.
		if (args.includes("--hand-off")) return;
		ref = args.find((a) => !a.startsWith("--"));
	} else if (action !== "ready") return;
	if (!ref || !/^(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/)?[1-9]\d*$/i.test(ref)) return;
	facts.prRefs.push(ref.toLowerCase());
	if (action !== "review") facts.commands.push(action);
}

/** The background command whose output file a Claude tool call only looked at, sleeping first or not, else undefined. */
function claudePoll({ name, input }: Record<string, unknown>): string | undefined {
	const { command, file_path } = (input ?? {}) as { command?: unknown; file_path?: unknown };
	const words =
		name === "Read"
			? [file_path]
			: name === "Bash" && typeof command === "string" && command.includes(".output")
				? simpleCommands(command).flatMap(({ argv: [program, ...args] }) =>
						program === "sleep" ? [] : ["cat", "head", "tail"].includes(program ?? "") ? args : [undefined],
					)
				: [undefined];
	if (words.some((word) => typeof word !== "string")) return;
	const files = (words as string[]).filter((word) => !/^(?:-.*|[+-]?\d+)$/.test(word));
	return files.length === 1 ? /[\\/]tasks[\\/](\w+)\.output$/.exec(files[0]!)?.[1] : undefined;
}

/** What Claude Code shows for a command that printed nothing and for an empty file. */
const CLAUDE_BLANK =
	/^(?:|\(Bash completed with no output\)|<system-reminder>[^<]*contents are empty\.<\/system-reminder>)$/;

function readClaude(path: string, facts: TranscriptFacts, charged: Set<string>, window?: UsageWindow): void {
	const asked = new Map<string, number>();
	let turn: number | undefined;
	/** When the open turn last recorded a response or a tool's result. */
	let active: number | undefined;
	/** Whether the latest activity was a response calling no tool, after which only a prompt resumes the session. */
	let rested = false;
	let stopBlocked = false;
	const endTurn = (end: number | undefined) => {
		completeTurn(facts, turn, end);
		turn = undefined;
		active = undefined;
	};
	/** Each response's tokens, and its tool calls not yet known to be empty polls. One line holds one of its blocks. */
	const responses = new Map<string, { tokens: number; calls: Set<string> }>();
	const polls = new Map<string, { response: string; task: string }>();
	/** What each background command's last look showed. */
	const shown = new Map<string, string>();
	eachLine(path, (line, complete) => {
		const ask = line.includes('"AskUserQuestion"');
		const delegate = line.includes("delegate_task");
		const user = /"type"\s*:\s*"user"/.test(line);
		const stop = line.includes('"stop_hook_summary"');
		const assistant = /"type"\s*:\s*"assistant"/.test(line);
		const prior = ask || delegate || line.includes("Base directory for this skill") || line.includes('"tool_use_id"');
		if (!user && !stop && !assistant && !prior) return;
		const record = parseLine(
			path,
			line,
			complete,
			prior
				? undefined
				: () => {
						if (!user && !stop) return;
						endTurn(active);
						stopBlocked = false;
					},
		);
		if (!record) return;
		if (record.type === "system" && record.subtype === "stop_hook_summary") {
			if (!stopBlocked) endTurn(timestamp(record));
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
			// A sub-agent's prompts are marked meta, as are the notes between its calls.
			(!record.isMeta || (record.isSidechain && (turn === undefined || rested) && typeof content === "string")) &&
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
				endTurn(active);
				turn =
					record.interruptedByShutdown ||
					(typeof first === "string" && first.startsWith("[Request interrupted by user"))
						? undefined
						: timestamp(record);
				stopBlocked = false;
			}
		}
		if (!Array.isArray(content)) return;
		if (record.type === "assistant" || content.some((b) => b?.type === "tool_result")) {
			active = timestamp(record);
			rested = record.type === "assistant" && content.every((b) => b?.type !== "tool_use");
		}
		const response = record.type === "assistant" ? claudeUsage(record, window) : undefined;
		if (response && !charged.has(response.id)) {
			facts.emptyPolls ??= { turns: 0, tokens: 0 };
			if (!responses.has(response.id)) responses.set(response.id, { tokens: response.tokens, calls: new Set() });
			for (const block of content as Record<string, unknown>[]) {
				if (block?.type !== "tool_use") continue;
				responses.get(response.id)!.calls.add(String(block.id));
				const task = claudePoll(block);
				if (task !== undefined) polls.set(String(block.id), { response: response.id, task });
			}
		}
		for (const block of content as Record<string, unknown>[]) {
			const poll = block?.type === "tool_result" ? polls.get(String(block.tool_use_id)) : undefined;
			if (poll) {
				const parts = Array.isArray(block.content) ? block.content : [{ text: block.content }];
				const text = parts
					.map((part) => String(part?.text ?? ""))
					.join("")
					.trim();
				// A finished command's log is reread, not polled.
				const empty =
					!/\[exited with code -?\d+\]$/.test(text) && (CLAUDE_BLANK.test(text) || shown.get(poll.task) === text);
				shown.set(poll.task, text);
				if (empty && !block.is_error) responses.get(poll.response)!.calls.delete(String(block.tool_use_id));
			}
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
	endTurn(active);
	const polled = new Set([...polls.values()].map((poll) => poll.response));
	for (const [id, { tokens, calls }] of responses) {
		charged.add(id);
		if (calls.size || !polled.has(id)) continue;
		facts.emptyPolls!.turns++;
		facts.emptyPolls!.tokens += tokens;
	}
}

type UsageWindow = { start: number; end: number };
type ResponseUsage = { id: string; tokens: number };

/** A Claude response's ID and input tokens, cache reads and writes included, unless it falls outside `window`. */
function claudeUsage(record: Record<string, unknown>, window?: UsageWindow): ResponseUsage | undefined {
	const { id, usage } = (record.message ?? {}) as { id?: unknown; usage?: Record<string, unknown> };
	const at = timestamp(record);
	if (typeof id !== "string" || !usage || (window && (at === undefined || at < window.start || at > window.end)))
		return;
	const counts = [usage.input_tokens, usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0];
	if (!counts.every((n): n is number => Number.isSafeInteger(n) && (n as number) >= 0)) return;
	return { id, tokens: counts.reduce((sum, n) => sum + n, 0) };
}

// Match standalone waits only. A script doing other work cannot be charged wholly to polling.
function pollSession(script: string): number | undefined {
	const code = script.replace(/^\s*\/\/ @exec:[^\n]*\n/, "").trim();
	const call = /await\s+tools\.write_stdin\(\s*\{([^{}]*)\}\s*\)/.exec(code);
	if (
		!call ||
		!/^(?:(?:const|let|var)\s+\w+\s*=|text\(\s*(?:JSON\.stringify\(|\()?)?$/.test(code.slice(0, call.index).trim())
	)
		return;
	if (/\btools\./.test(code.slice(call.index + call[0].length))) return;
	const args = call[1]!;
	if (!/(?:^|,)\s*["']?chars["']?\s*:\s*(?:""|'')\s*(?:,|$)/.test(args)) return;
	const id = /(?:^|,)\s*["']?session_id["']?\s*:\s*(\d+)\s*(?:,|$)/.exec(args)?.[1];
	if (id) return Number(id);
}

function pollResult(output: unknown, session: number) {
	if (Array.isArray(output)) {
		const [header, ...parts] = output;
		if (
			typeof header?.text !== "string" ||
			!header.text.startsWith("Script completed\n") ||
			!parts.length ||
			parts.some((p) => typeof p?.text !== "string")
		)
			return;
		output = parts.map((p) => p.text).join("");
	}
	if (output === "") return "blank";
	if (typeof output !== "string") return;
	if (output.trim() === `SESSION_ID=${session}`) return "running";
	try {
		const result = JSON.parse(output);
		if (result?.session_id === session && result.exit_code == null && result.output === "") return "running";
	} catch {
		// Most scripts print just the process output.
	}
}

function readCodex(path: string, facts: TranscriptFacts, charged: Set<string>, window?: UsageWindow): void {
	const asked = new Map<string, { start: number; blocking: boolean }>();
	const started = new Map<string, number>();
	/** The latest instant any line recorded. */
	let latest: number | undefined;
	const endTurns = () => {
		for (const start of started.values()) completeTurn(facts, start, latest);
		started.clear();
	};
	type Poll = { session: number; usage?: ResponseUsage };
	const pending = new Map<string, Poll>();
	const response: Poll[] = [];
	const blank = new Map<number, ResponseUsage>();
	function charge({ id, tokens }: ResponseUsage) {
		if (!facts.emptyPolls || charged.has(id)) return;
		charged.add(id);
		facts.emptyPolls.turns++;
		facts.emptyPolls.tokens += tokens;
	}
	let copiedUntil = 0;
	eachLine(path, (line, complete) => {
		const starting = line.includes('"task_started"');
		// A turn still open when another starts was killed at its last line.
		if (starting) endTurns();
		const at = Date.parse(/"timestamp"\s*:\s*"([^"]+)"/.exec(line)?.[1] ?? "");
		if (!Number.isNaN(at)) latest = at;
		const call = /"call_id"\s*:\s*"([^"]+)"/.exec(line)?.[1];
		const prior =
			line.includes("request_user_input") ||
			line.includes("send_user_message_question_reply") ||
			line.includes("delegate_task") ||
			line.includes('"skills"') ||
			line.includes('"forked_from_id"') ||
			/"name"\s*:\s*"(?:exec|exec_command|shell)"/.test(line) ||
			(call !== undefined && (asked.get(call)?.blocking || pending.has(call)));
		if (
			!prior &&
			!line.includes('"token_usage_record"') &&
			!starting &&
			!line.includes('"task_complete"') &&
			!line.includes('"turn_aborted"')
		)
			return;
		const record = parseLine(path, line, complete, prior ? undefined : endTurns);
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
		if (record.type === "token_usage_record") {
			const tokens = (item.usage as { input_tokens?: unknown } | undefined)?.input_tokens;
			const at = timestamp(record);
			if (
				typeof item.response_id === "string" &&
				typeof tokens === "number" &&
				Number.isSafeInteger(tokens) &&
				tokens >= 0 &&
				(!window || (at !== undefined && at >= window.start && at <= window.end))
			) {
				facts.emptyPolls ??= { turns: 0, tokens: 0 };
				for (const poll of response) poll.usage = { id: item.response_id, tokens };
			}
			response.length = 0;
			return;
		}
		if (record.type !== "response_item") return;
		if (item.type === "custom_tool_call_output" && typeof item.call_id === "string") {
			const poll = pending.get(item.call_id);
			pending.delete(item.call_id);
			if (!poll?.usage) return;
			const result = pollResult(item.output, poll.session);
			if (result === "running") charge(poll.usage);
			// Printing only r.output hides exit status. A subsequent poll corroborates a blank result.
			if (result === "blank") blank.set(poll.session, poll.usage);
			return;
		}
		if ((item.type === "function_call" || item.type === "custom_tool_call") && isDelegateTool(item.name)) {
			facts.delegated = true;
			return;
		}
		if (
			(item.type === "function_call" || item.type === "custom_tool_call") &&
			(item.name === "exec" || item.name === "exec_command" || item.name === "shell")
		) {
			if (copiedUntil && (timestamp(record) ?? 0) < copiedUntil) return;
			const { script, commands } = codexCall(item);
			const session = script && pollSession(script);
			if (typeof session === "number" && typeof item.call_id === "string") {
				const previous = blank.get(session);
				if (previous) charge(previous);
				blank.delete(session);
				const poll = { session };
				pending.set(item.call_id, poll);
				response.push(poll);
			}
			for (const command of commands) {
				if (!command.includes("quest")) continue;
				for (const { argv } of simpleCommands(command)) unwrap(argv, { quest: (args) => addQuestCommand(facts, args) });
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
			(item.internal_chat_message_metadata_passthrough as Record<string, unknown> | undefined)?.content_item_metadata as
				| unknown[]
				| undefined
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
	endTurns();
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
 * classification, and turns from each user input to the last step before the next; waits stay unknown.
 */
function readAgy(path: string, facts: TranscriptFacts): void {
	agyCalls(path, (call) => {
		if (isDelegateTool(call.name)) facts.delegated = true;
		else addQuestSkill(facts, agySkill(call));
	});
	let turn: number | undefined;
	let active: number | undefined;
	eachLine(path, (line, complete) => {
		const step = parseLine(path, line, complete, () => {});
		const at = Date.parse(String(step?.created_at));
		if (Number.isNaN(at)) return;
		if (step!.type === "USER_INPUT") {
			completeTurn(facts, turn, active);
			turn = at;
		}
		active = at;
	});
	completeTurn(facts, turn, active);
}

function agyCalls(path: string, visit: (call: Record<string, unknown>, step: Record<string, unknown>) => void): void {
	eachLine(path, (line, complete) => {
		if (!line.includes('"tool_calls"') || (!line.includes("quest skill") && !line.includes("delegate_task"))) return;
		const step = parseLine(path, line, complete);
		if (!step || !Array.isArray(step.tool_calls)) return;
		for (const call of step.tool_calls) if (call && typeof call === "object") visit(call, step);
	});
}

function agySkill(call: Record<string, unknown>): string | null {
	if (call.name !== "run_command" || !call.args || typeof call.args !== "object") return null;
	const cmd = unwrapAgyArg((call.args as Record<string, unknown>).CommandLine);
	const skill = cmd ? AGY_SKILL_COMMAND.exec(cmd)?.[1] : undefined;
	return skill ? `quest-${skill}` : null;
}

/** The quest skills an Antigravity session loaded and when, epoch ms, oldest first; steps without a time are left out. */
export function agySkillLoads(files: string[]): { skill: string; at: number }[] {
	const loads: { skill: string; at: number }[] = [];
	for (const path of files)
		agyCalls(path, (call, step) => {
			const skill = agySkill(call);
			const at = typeof step.created_at === "string" ? Date.parse(step.created_at) : NaN;
			if (skill && !Number.isNaN(at)) loads.push({ skill, at });
		});
	return loads.sort((a, b) => a.at - b.at);
}
