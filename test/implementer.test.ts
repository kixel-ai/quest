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

const session = (harness: string, id: string, extra: Partial<Session> = {}): Session => ({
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
	files: [],
	...extra,
});

const claudeReply = (minute: number, model: string, effort?: string, sidechain = false) =>
	line({
		type: "assistant",
		timestamp: at(minute),
		isSidechain: sidechain,
		message: { model, role: "assistant", content: [] },
		...(effort === undefined ? {} : { effort }),
	});

/** A home with one Claude Code transcript for session `id`. */
function claudeHome(id: string, body: string): string {
	const home = tempDir();
	const dir = join(home, ".claude", "projects", "-w");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${id}.jsonl`),
		line({ type: "user", timestamp: at(0), message: { content: "hi" } }) + body,
	);
	return home;
}

/** A home with one Codex rollout for thread `id`. */
function codexHome(id: string, body: string): string {
	const home = tempDir();
	const dir = join(home, ".codex", "sessions", "2026", "12", "01");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `rollout-2026-12-01T10-00-00-${id}.jsonl`),
		line({ type: "session_meta", timestamp: at(0), payload: { id } }) + body,
	);
	return home;
}

const turnContext = (minute: number, payload: object) =>
	line({ type: "turn_context", timestamp: at(minute), payload: { turn_id: `t${minute}`, ...payload } });

describe("sessionWriter", () => {
	test("reads a Claude Code session's most-spend pair for the line and its latest turn", () => {
		const home = claudeHome(
			"c1",
			claudeReply(1, "claude-opus-5-5", "high") +
				claudeReply(2, "<synthetic>") +
				// An inline sub-agent reply is not the session's own turn.
				claudeReply(3, "claude-haiku-5-5", "low", true) +
				claudeReply(4, "claude-opus-5-5", "medium"),
		);
		let asked: Date | undefined;
		const writer = sessionWriter({
			env: { CLAUDE_CODE_SESSION_ID: "c1", CLAUDE_EFFORT: "xhigh" },
			home,
			sessions: (since) => {
				asked = since;
				return [
					session("claude", "c1", {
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
			latest: { model: "claude-opus-5-5", effort: "medium" },
		});
		expect(implementerLine(writer)).toBe("Implementer: Claude Code, claude-opus-5-5, high");
	});

	test("reads a Codex rollout's turns from its turn contexts and applied settings", () => {
		const home = codexHome(
			"x1",
			line({
				type: "event_msg",
				timestamp: at(1),
				payload: {
					type: "thread_settings_applied",
					thread_settings: { model: "gpt-6.2-sol", reasoning_effort: "xhigh" },
				},
			}) +
				// A turn context naming neither keeps the applied settings.
				turnContext(2, {}) +
				turnContext(3, {
					model: "gpt-6.2-sol",
					collaboration_mode: { mode: "default", settings: { reasoning_effort: "high" } },
				}),
		);
		const writer = sessionWriter({
			env: { CODEX_THREAD_ID: "x1" },
			home,
			sessions: () => [
				session("codex", "x1", { models: [spent("gpt-6.2-sol", "high", 1), spent("gpt-6.2-sol", "xhigh", 5)] }),
			],
		});
		expect(writer.latest).toEqual({ model: "gpt-6.2-sol", effort: "high" });
		expect(implementerLine(writer)).toBe("Implementer: Codex, gpt-6.2-sol, xhigh");
	});

	test("picks the newer of two sessions the environment names", () => {
		const home = claudeHome("c1", claudeReply(1, "claude-opus-5-5", "high"));
		mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
		writeFileSync(
			join(home, ".codex", "sessions", "rollout-2026-12-01T10-05-00-x1.jsonl"),
			turnContext(5, { model: "gpt-6.2-sol", effort: "medium" }),
		);
		const writer = sessionWriter({
			env: { CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" },
			home,
			sessions: () => [
				session("claude", "c1", { end: Date.parse(at(5)), models: [spent("claude-opus-5-5", "high", 9)] }),
				session("codex", "x1", { end: Date.parse(at(9)), models: [spent("gpt-6.2-sol", "medium", 1)] }),
			],
		});
		expect(implementerLine(writer)).toBe("Implementer: Codex, gpt-6.2-sol, medium");
	});

	test("fails loudly rather than guess", () => {
		const fails = (env: NodeJS.ProcessEnv, home: string, sessions: Session[] | null, error: RegExp) =>
			expect(() => sessionWriter({ env, home, sessions: () => sessions })).toThrow(error);
		const opus = claudeHome("c1", claudeReply(1, "claude-opus-5-5", "high"));
		// Outside an agent session, with no transcript, or without token-max.
		fails({}, opus, [], /not in an agent session/);
		fails({ CLAUDE_CODE_SESSION_ID: "c2" }, opus, [], /no transcript/);
		fails({ CLAUDE_CODE_SESSION_ID: "c1" }, opus, null, /token-max is not installed/);
		// Spend recorded without an effort.
		fails(
			{ CLAUDE_CODE_SESSION_ID: "c1" },
			opus,
			[session("claude", "c1", { models: [spent("claude-opus-5-5", null, 1)] })],
			/most-spend requests: no effort recorded/,
		);
		// A latest turn recorded without an effort.
		fails(
			{ CLAUDE_CODE_SESSION_ID: "c1" },
			claudeHome("c1", claudeReply(1, "claude-opus-5-5")),
			[session("claude", "c1")],
			/latest turn: no effort recorded/,
		);
		// A sub-agent made a newer request, so it may be the one running.
		fails(
			{ CLAUDE_CODE_SESSION_ID: "c1" },
			opus,
			[session("claude", "c1"), session("claude", "a1", { parent: "c1", end: Date.parse(at(31)) })],
			/sub-agent, a1/,
		);
	});
});
