import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { implementerLine, sessionWriter } from "../packages/cli/src/implementer";
import type { Session, Spent } from "../packages/cli/src/usage";
import { tempDir } from "./fixture";

const line = (value: object) => `${JSON.stringify(value)}\n`;
const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

const spent = (model: string, effort: string | null, cost: number): Spent => ({
	model,
	effort,
	input: 1,
	cacheWrite: 0,
	cacheRead: 0,
	output: 1,
	cost,
	complete: true,
});

const session = (harness: string, id: string, files: string[], extra: Partial<Session> = {}): Session => ({
	host: null,
	harness,
	id,
	parent: null,
	review: false,
	cwd: "/w",
	repositories: null,
	branches: [],
	start: Date.parse(at(0)),
	end: Date.parse(at(30)),
	models: [spent("m", "high", 1)],
	cost: 1,
	complete: true,
	skippedLines: 0,
	files,
	...extra,
});

const claudeReply = (minute: number, model: string, effort?: string, content: object[] = []) =>
	line({
		type: "assistant",
		timestamp: at(minute),
		message: { model, role: "assistant", content },
		...(effort === undefined ? {} : { effort }),
	});
/** A Claude reply calling Bash with `command`, and optionally its result. */
const claudeCall = (minute: number, id: string, command: string, answered: boolean) =>
	claudeReply(minute, "claude-opus-5-5", "high", [{ type: "tool_use", id, name: "Bash", input: { command } }]) +
	(answered
		? line({
				type: "user",
				timestamp: at(minute),
				message: { content: [{ type: "tool_result", tool_use_id: id }] },
			})
		: "");

/** Write a Claude Code transcript for session `id` under `home`, returning its path. */
function claudeLog(home: string, id: string, body: string, sub?: string): string {
	const dir = join(home, ".claude", "projects", "-w", ...(sub ? [sub, "subagents"] : []));
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${id}.jsonl`);
	writeFileSync(path, line({ type: "user", timestamp: at(0), message: { content: "hi" } }) + body);
	return path;
}

/** Write a Codex rollout for thread `id` under `home`, returning its path. */
function codexLog(home: string, id: string, body: string): string {
	const dir = join(home, ".codex", "sessions", "2026", "12", "01");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `rollout-2026-12-01T10-00-00-${id}.jsonl`);
	writeFileSync(path, line({ type: "session_meta", timestamp: at(0), payload: { id } }) + body);
	return path;
}

const turnContext = (minute: number, payload: object) =>
	line({ type: "turn_context", timestamp: at(minute), payload: { turn_id: `t${minute}`, ...payload } });

describe("sessionWriter", () => {
	test("reads a Claude Code session's most-spend pair for the line", () => {
		const home = tempDir();
		const path = claudeLog(
			home,
			"c1",
			claudeReply(1, "claude-opus-5-5", "high") + '{"type":"assistant", not json\n',
		);
		let asked: Date | undefined;
		const writer = sessionWriter({
			env: { CLAUDE_CODE_SESSION_ID: "c1", CLAUDE_EFFORT: "xhigh" },
			home,
			sessions: (since) => {
				asked = since;
				return [
					session("claude", "c1", [path], {
						models: [spent("claude-opus-5-5", "high", 3), spent("claude-opus-5-5", "medium", 1)],
					}),
				];
			},
		});
		// The whole session is priced, from its first record.
		expect(asked?.toISOString()).toBe(at(0));
		expect(writer).toEqual({
			harness: "claude",
			session: "c1",
			spent: { model: "claude-opus-5-5", effort: "high" },
		});
		expect(implementerLine(writer)).toBe("Implementer: Claude Code, claude-opus-5-5, high");
	});

	test("picks the session whose transcript holds the waiting call", () => {
		const home = tempDir();
		// A busy parent's newer request does not make it the caller.
		const parent = claudeLog(
			home,
			"c1",
			claudeCall(1, "t1", "quest implementer", true) +
				// The parent waits on its sub-agent's call, whose prompt names the command.
				claudeReply(9, "claude-opus-5-5", "high", [
					{ type: "tool_use", id: "t3", name: "Agent", input: { prompt: "run quest implementer" } },
				]),
		);
		const child = claudeLog(home, "a1", claudeCall(5, "t2", "bun run --silent quest implementer", false), "c1");
		const codex = codexLog(
			home,
			"x1",
			turnContext(1, { model: "gpt-6.2-sol", effort: "medium" }) +
				line({
					type: "response_item",
					timestamp: at(2),
					payload: {
						type: "function_call",
						name: "exec_command",
						call_id: "k1",
						arguments: '{"cmd":"quest implementer"}',
					},
				}) +
				line({
					type: "response_item",
					timestamp: at(3),
					payload: { type: "function_call_output", call_id: "k1" },
				}),
		);
		const writer = sessionWriter({
			env: { CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" },
			home,
			sessions: () => [
				session("claude", "c1", [parent], {
					end: Date.parse(at(9)),
					models: [spent("claude-opus-5-5", "high", 9)],
				}),
				session("claude", "a1", [child], {
					parent: "c1",
					end: Date.parse(at(5)),
					models: [spent("claude-sonnet-5-5", "high", 1)],
				}),
				session("codex", "x1", [codex], { models: [spent("gpt-6.2-sol", "medium", 1)] }),
			],
		});
		expect(writer.session).toBe("a1");
		expect(implementerLine(writer)).toBe("Implementer: Claude Code, claude-sonnet-5-5, high");
	});

	test("tells concurrent sibling sub-agents apart by the hook's ID", () => {
		const home = tempDir();
		const parent = claudeLog(
			home,
			"c1",
			claudeReply(1, "claude-opus-5-5", "high", [
				{ type: "tool_use", id: "t1", name: "Agent", input: { prompt: "write it" } },
				{ type: "tool_use", id: "t2", name: "Agent", input: { prompt: "write that" } },
			]),
		);
		// Both siblings run `quest implementer` at once, so both transcripts hold a waiting call.
		const first = claudeLog(home, "a1", claudeCall(2, "s1", "quest implementer", false), "c1");
		const second = claudeLog(home, "a2", claudeCall(3, "s2", "quest implementer", false), "c1");
		const sessions = () => [
			session("claude", "c1", [parent], { models: [spent("claude-opus-5-5", "high", 9)] }),
			session("claude", "a1", [first], { parent: "c1", models: [spent("claude-opus-5-5", "medium", 1)] }),
			session("claude", "a2", [second], { parent: "c1", models: [spent("claude-sonnet-5-5", "xhigh", 1)] }),
		];
		const env = { CLAUDE_CODE_SESSION_ID: "c1" };
		expect(() => sessionWriter({ env, home, sessions })).toThrow(
			/cannot tell which of 3 sessions is running: 2 of their transcripts .* `quest setup`'s hook/,
		);
		expect(sessionWriter({ env, home, sessions, claudeSession: "a2" })).toEqual({
			harness: "claude",
			session: "a2",
			spent: { model: "claude-sonnet-5-5", effort: "xhigh" },
		});
		expect(sessionWriter({ env, home, sessions, claudeSession: "a1" }).spent.effort).toBe("medium");
		// A parent's own call names the parent, though its sub-agents wait on theirs.
		expect(sessionWriter({ env, home, sessions, claudeSession: "c1" }).session).toBe("c1");
		// An ID that is neither the environment's session nor its sub-agent's fails rather than falling back.
		expect(() => sessionWriter({ env, home, sessions, claudeSession: "other" })).toThrow(
			/claude session other is neither the environment's session nor one of its sub-agents/,
		);
	});

	test("fails loudly rather than guess", () => {
		const home = tempDir();
		const path = claudeLog(home, "c1", claudeReply(1, "claude-opus-5-5", "high"));
		const fails = (env: NodeJS.ProcessEnv, sessions: Session[] | null, error: RegExp) =>
			expect(() => sessionWriter({ env, home, sessions: () => sessions })).toThrow(error);
		fails({}, [], /not in an agent session/);
		fails({ CLAUDE_CODE_SESSION_ID: "c2" }, [], /no transcript on this host of claude session c2/);
		fails({ CLAUDE_CODE_SESSION_ID: "c1" }, null, /token-max is not installed/);
		fails({ CLAUDE_CODE_SESSION_ID: "c1" }, [], /token-max lists no claude session c1/);
		fails(
			{ CLAUDE_CODE_SESSION_ID: "c1" },
			[session("claude", "c1", [path], { models: [spent("claude-opus-5-5", null, 1)] })],
			/most-spend requests record no effort/,
		);
		// With a sub-agent, neither transcript holds a waiting call.
		const child = claudeLog(home, "a1", claudeReply(2, "claude-sonnet-5-5", "high"), "c1");
		fails(
			{ CLAUDE_CODE_SESSION_ID: "c1" },
			[session("claude", "c1", [path]), session("claude", "a1", [child], { parent: "c1" })],
			/cannot tell which of 2 sessions is running: 0 of their transcripts/,
		);
	});
});
