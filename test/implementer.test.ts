import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveRouting } from "../packages/cli/src/review/routing";
import {
	implementerLine,
	invokingSession,
	latestModel,
	sessionWriter,
	type TranscriptSession,
} from "../packages/cli/src/telemetry/implementer";
import type { Session, Spent } from "../packages/cli/src/telemetry/sessions";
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
	deferredBytes: 0,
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
/** Write a Claude Code transcript for session `id` under `home`, returning its path. */
function claudeLog(home: string, id: string, body: string, sub?: string): string {
	const dir = join(home, ".claude", "projects", "-w", ...(sub ? [sub, "subagents"] : []));
	mkdirSync(dir, { recursive: true });
	const path = join(dir, sub ? `agent-${id}.jsonl` : `${id}.jsonl`);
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
	test("reads a Claude Code session's most-spend pair for the line and its latest turn", () => {
		const home = tempDir();
		const path = claudeLog(
			home,
			"c1",
			claudeReply(1, "claude-opus-5-5", "high") +
				claudeReply(2, "<synthetic>") +
				claudeReply(4, "claude-opus-5-5", "medium") +
				'{"type":"assistant", not json\n',
		);
		let asked: [Date, TranscriptSession] | undefined;
		const env = { CLAUDE_CODE_SESSION_ID: "c1", CLAUDE_EFFORT: "xhigh" };
		const writer = sessionWriter(invokingSession(env, "c1"), {
			env,
			home,
			sessions: (since, only) => {
				asked = [since, only];
				return [
					session("claude", "c1", [path], {
						models: [spent("claude-opus-5-5", "high", 3), spent("claude-opus-5-5", "medium", 1)],
					}),
				];
			},
		});
		// The whole session is priced, from its first record, reading only its own transcripts.
		expect(asked).toEqual([new Date(at(0)), { harness: "claude", session: "c1" }]);
		expect(writer).toEqual({
			harness: "claude",
			session: "c1",
			spent: { model: "claude-opus-5-5", effort: "high" },
		});
		expect(implementerLine(writer)).toBe("Implementer: Claude Code, claude-opus-5-5, high");
		expect(latestModel(invokingSession(env, "c1")!, { env, home })).toBe("claude-opus-5-5");
	});

	test("reads a Codex rollout's turns from its turn contexts and applied settings", () => {
		const home = tempDir();
		const path = codexLog(
			home,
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
		const writer = sessionWriter(invokingSession({ CODEX_THREAD_ID: "x1" }, undefined), {
			env: { CODEX_THREAD_ID: "x1" },
			home,
			sessions: () => [
				session("codex", "x1", [path], {
					models: [spent("gpt-6.2-sol", "high", 1), spent("gpt-6.2-sol", "xhigh", 5)],
				}),
			],
		});
		expect(latestModel({ harness: "codex", session: "x1" }, { env: {}, home })).toBe("gpt-6.2-sol");
		expect(implementerLine(writer)).toBe("Implementer: Codex, gpt-6.2-sol, xhigh");
	});

	test("reads the session the trusted identity names, among concurrent siblings and across harnesses", () => {
		const home = tempDir();
		const parent = claudeLog(home, "c1", claudeReply(1, "claude-opus-5-5", "high"));
		const first = claudeLog(home, "a1", claudeReply(5, "claude-sonnet-5-5", "high"), "c1");
		const second = claudeLog(home, "a2", claudeReply(6, "claude-opus-5-5", "medium"), "c1");
		const codex = codexLog(home, "x1", turnContext(1, { model: "gpt-6.2-sol", effort: "medium" }));
		const sessions = () => [
			session("claude", "c1", [parent], { models: [spent("claude-opus-5-5", "high", 9)] }),
			session("claude", "a1", [first], { parent: "c1", models: [spent("claude-sonnet-5-5", "high", 1)] }),
			session("claude", "a2", [second], { parent: "c1", models: [spent("claude-opus-5-5", "medium", 2)] }),
			session("codex", "x1", [codex], { models: [spent("gpt-6.2-sol", "medium", 1)] }),
		];
		// Both children's Bash carries the parent's ID; the hook appends each one's own agent ID.
		const env = { CLAUDE_CODE_SESSION_ID: "c1" };
		const of = (claude: string | undefined, vars: NodeJS.ProcessEnv = env) =>
			implementerLine(sessionWriter(invokingSession(vars, claude), { env: vars, home, sessions }));
		expect(of("a1")).toBe("Implementer: Claude Code, claude-sonnet-5-5, high");
		expect(of("a2")).toBe("Implementer: Claude Code, claude-opus-5-5, medium");
		expect(of("c1")).toBe("Implementer: Claude Code, claude-opus-5-5, high");
		// A lone Codex thread is itself.
		expect(of(undefined, { CODEX_THREAD_ID: "x1" })).toBe("Implementer: Codex, gpt-6.2-sol, medium");
		// A Claude Code worker a Codex thread started inherits CODEX_THREAD_ID, and a Codex thread a Claude Code
		// session started inherits CLAUDE_CODE_SESSION_ID: unnamed by the hook, neither is told from the other.
		expect(() => of(undefined, { CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" })).toThrow(
			/hook did not name this Claude Code session/,
		);
		// A review reads each child's own latest turn from its transcript alone.
		expect(latestModel(invokingSession(env, "a1")!, { env, home })).toBe("claude-sonnet-5-5");
		expect(latestModel(invokingSession(env, "a2")!, { env, home })).toBe("claude-opus-5-5");
		expect(latestModel({ harness: "claude", session: "gone" }, { env, home })).toBeNull();
	});

	test("a review reads the latest turn's model even when that turn records no effort", () => {
		const home = tempDir();
		claudeLog(home, "c1", claudeReply(1, "claude-sonnet-5-5", "high") + claudeReply(2, "claude-opus-5-5"));
		const env = { CLAUDE_CODE_SESSION_ID: "c1" };
		expect(latestModel(invokingSession(env, "c1")!, { env, home })).toBe("claude-opus-5-5");
	});

	test("prints the line when only the latest turn records no effort", () => {
		const home = tempDir();
		const path = claudeLog(home, "c1", claudeReply(1, "claude-opus-5-5", "high") + claudeReply(2, "other"));
		const writer = sessionWriter(invokingSession({}, "c1"), {
			env: { CLAUDE_CODE_SESSION_ID: "c1" },
			home,
			sessions: () => [session("claude", "c1", [path], { models: [spent("claude-opus-5-5", "high", 1)] })],
		});
		// A review still counts the latest turn's model, which records no effort.
		expect(latestModel({ harness: "claude", session: "c1" }, { env: {}, home })).toBe("other");
		expect(implementerLine(writer)).toBe("Implementer: Claude Code, claude-opus-5-5, high");
	});

	test("reads a routed Antigravity session when ANTIGRAVITY_CONVERSATION_ID is set", () => {
		const env = { XDG_STATE_HOME: tempDir(), ANTIGRAVITY_CONVERSATION_ID: "conv-1" };
		saveRouting(env, "agy", "conv-1", {
			size: "M",
			picked: { harness: "agy", model: "gemini-4-neon", effort: "high" },
			arm: null,
			cohort: null,
			passed: [],
		});
		const writer = sessionWriter(invokingSession(env, undefined), { env, home: tempDir(), sessions: () => null });
		expect(writer).toEqual({
			harness: "agy",
			session: "conv-1",
			spent: { model: "gemini-4-neon", effort: "high" },
		});
		expect(implementerLine(writer)).toBe("Implementer: Antigravity, gemini-4-neon, high");
	});

	test("fails loudly rather than guess", () => {
		const home = tempDir();
		const path = claudeLog(home, "c1", claudeReply(1, "claude-opus-5-5", "high"));
		const fails = (claude: string | undefined, sessions: Session[] | null, error: RegExp, env = {}) =>
			expect(() => sessionWriter(invokingSession(env, claude), { env, home, sessions: () => sessions })).toThrow(error);
		fails(undefined, [], /not in an agent session/);
		fails(undefined, [], /no routing recorded on this host for agy conversation conv-missing/, {
			ANTIGRAVITY_CONVERSATION_ID: "conv-missing",
			XDG_STATE_HOME: tempDir(),
		});
		// Without the hook's identity, a Claude Code sub-agent cannot be told from its parent.
		fails(undefined, [], /hook did not name this Claude Code session/, { CLAUDE_CODE_SESSION_ID: "c1" });
		fails("c2", [], /no transcript on this host of claude session c2/);
		fails("c1", null, /token-max is not installed.*0\.2\.0 or newer.*cargo install --locked token-max/);
		fails("c1", [], /token-max lists no claude session c1/);
		fails(
			"c1",
			[session("claude", "c1", [path], { models: [spent("claude-opus-5-5", null, 1)] })],
			/most-spend requests record no effort/,
		);
	});
});
