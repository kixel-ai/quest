import { describe, expect, test, vi } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LoggedWait, logWait, pullWaitKind, readWaits, waitsDirectory } from "../packages/cli/src/pr/waits";
import { buildRecords } from "../packages/cli/src/telemetry/records";
import { type Pull, type Session, sessionRecords } from "../packages/cli/src/telemetry/sessions";
import { transcriptFacts } from "../packages/cli/src/telemetry/transcript";
import {
	type BreakageRecord,
	parseBreakage,
	parseRecord,
	parseUpload,
	parseWorkerUpload,
	type SessionRecord,
	type SessionWait,
} from "../packages/core/src";
import { tempDir } from "./fixture";

const record = (extra: Partial<SessionRecord> = {}): SessionRecord => ({
	harness: "claude",
	session: "s1",
	parent: null,
	repository: "acme/proj",
	branch: "quest/m0/a",
	quest: "quest/m0/a.md",
	pulls: [10],
	role: "implementing",
	models: [
		{
			model: "claude-opus-5-5",
			effort: "high",
			input: 1,
			cacheWrite: 2,
			cacheRead: 3,
			output: 4,
			cost: 0.5,
			complete: true,
		},
	],
	cost: 0.5,
	complete: true,
	start: "2026-11-06T10:00:00.000Z",
	end: "2026-11-06T11:00:00.000Z",
	waits: [{ kind: "pull", start: "2026-11-06T10:10:00.000Z", end: "2026-11-06T10:20:00.000Z", until: "checks:passed" }],
	gated: [
		{
			command: "just check",
			start: "2026-11-06T10:21:00.000Z",
			admitted: "2026-11-06T10:22:00.000Z",
			end: "2026-11-06T10:30:00.000Z",
			cpu: 1200,
		},
	],
	shell: [
		{
			calls: [{ command: "git status", start: "2026-11-06T10:31:00.000Z", end: "2026-11-06T10:31:01.000Z" }],
			cpu: 40,
			shared: false,
		},
	],
	split: null,
	routing: null,
	rulesVersion: "v1.0.0",
	...extra,
});

describe("parseRecord", () => {
	test("orders instants by time, not by their text", () => {
		expect(parseRecord(record({ start: "2026-11-06T10:00:00Z", end: "2026-11-06T10:00:00.001Z" })).end).toBe(
			"2026-11-06T10:00:00.001Z",
		);
	});

	test("keeps a well-formed record exactly", () => {
		const sent = record();
		expect(parseRecord(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
		expect(parseRecord(record({ waits: null, pulls: [], branch: null, quest: null }))).toMatchObject({
			waits: null,
		});
	});

	test("reads a record from a sender older than its rules version as unknown", () => {
		const { rulesVersion: _, ...older } = record();
		expect(parseRecord(older).rulesVersion).toBe("unknown");
	});

	test("keeps a breaking session's outcome, and a record without the breaker fields as sent", () => {
		expect(parseRecord(record())).not.toHaveProperty("breakerVerdict");
		for (const outcome of [
			{ breakerVerdict: "reproduced" },
			{ breakerVerdict: "clean" },
			{ breakerVerdict: "outage" },
			{ breakerVerdict: null },
			{},
		] as const) {
			const sent = record({ role: "breaking", ...outcome });
			expect(parseRecord(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
		}
		expect(parseRecord(record({ breakerVerdict: null }))).toMatchObject({
			role: "implementing",
			breakerVerdict: null,
		});
	});

	test.each([
		["an unknown field", { ...record(), extra: 1 }, "unknown field extra"],
		["a rules version that is no text", record({ rulesVersion: 1 as never }), "rules version"],
		["an unknown role", record({ role: "lurking" as never }), "role"],
		["a negative cost", record({ cost: -1 }), "cost"],
		["a PR listed twice", record({ pulls: [10, 10] }), "twice"],
		["a local-time instant", record({ start: "2026-11-06T10:00:00" }), "start"],
		[
			"a wait ending before it starts",
			record({
				waits: [{ kind: "person", start: "2026-11-06T10:20:00.000Z", end: "2026-11-06T10:10:00.000Z", until: null }],
			}),
			"ends before",
		],
		[
			"a gate wait naming an event",
			record({
				waits: [
					{
						kind: "gate-run",
						start: "2026-11-06T10:10:00.000Z",
						end: "2026-11-06T10:20:00.000Z",
						until: "merged",
					},
				],
			}),
			"names what ended it",
		],
		[
			"an end before its start in finer precision",
			record({ start: "2026-11-06T10:00:00.001Z", end: "2026-11-06T10:00:00Z" }),
			"ends before it starts",
		],
		["a mixed-case repository", record({ repository: "Acme/Proj" }), "lowercase"],
		[
			"a gated run admitted after it ended",
			record({ gated: [{ ...record().gated![0]!, admitted: "2026-11-06T10:31:00.000Z" }] }),
			"out of order",
		],
		[
			"a gated run that never started but used CPU",
			record({ gated: [{ ...record().gated![0]!, admitted: null }] }),
			"never started",
		],
		[
			"a gated command with its arguments",
			record({ gated: [{ ...record().gated![0]!, command: "gh pr view 1" }] }),
			"program names alone",
		],
		["a shell group without calls", record({ shell: [{ calls: [], cpu: 1, shared: false }] }), "calls"],
		[
			"a shell command over two lines",
			record({
				shell: [
					{
						calls: [
							{
								command: "a\nb",
								start: "2026-11-06T10:31:00.000Z",
								end: "2026-11-06T10:31:01.000Z",
							},
						],
						cpu: null,
						shared: false,
					},
				],
			}),
			"program names alone",
		],
		["a quest that is not a path", record({ quest: "a.md" }), "quest path"],
		["a breaker verdict on another role", record({ breakerVerdict: "clean" }), "breaker verdict on role implementing"],
		["an unknown breaker verdict", record({ role: "breaking", breakerVerdict: "flaky" as never }), "breaker verdict"],
		[
			"a breaker summary, which records never carry",
			{ ...record({ role: "breaking", breakerVerdict: "reproduced" }), breakerSummary: "x" },
			"unknown field breakerSummary",
		],
	])("refuses %s", (_, value, message) => {
		expect(() => parseRecord(value)).toThrow(message);
	});

	test("an upload fails whole on one bad record, a session sent twice, or more than one repository", () => {
		const upload = (records: unknown[]) => ({ repositoryId: 7, records, breakages: [] });
		expect(parseUpload(upload([record(), record({ session: "s2" })])).records).toHaveLength(2);
		expect(() => parseUpload(upload([record(), record({ session: "s2", cost: Number.NaN })]))).toThrow("cost");
		expect(() => parseUpload(upload([record(), record()]))).toThrow("twice");
		expect(() => parseUpload({ ...upload([]), more: true })).toThrow("unknown field");
		expect(() => parseUpload({ repositoryId: 7, records: [] })).toThrow("no breakage list");
		// The repository ID is the sender's resolution of the one repository the upload names.
		expect(() => parseUpload({ records: [], breakages: [] })).toThrow("repository ID");
		expect(() => parseUpload({ ...upload([]), repositoryId: 0 })).toThrow("repository ID");
		expect(() => parseUpload(upload([record(), record({ session: "s2", repository: "acme/other" })]))).toThrow(
			"more than one repository",
		);
		// The legacy Worker's body carries none.
		expect(parseWorkerUpload({ records: [record()], breakages: [] }).records).toHaveLength(1);
		expect(() => parseWorkerUpload(upload([]))).toThrow("unknown field repositoryId");
		// A record may name no session, but no upload carries one, since the store replaces records by session.
		expect(parseRecord(record({ session: null })).session).toBeNull();
		expect(() => parseUpload(upload([record({ session: null })]))).toThrow("names no session");
	});
});

const breakage = (extra: Partial<BreakageRecord> = {}): BreakageRecord => ({
	repository: "acme/proj",
	culprit: {
		number: 5,
		merged: "2026-11-01T10:00:00.000Z",
		tier: "low",
		size: "S",
		writers: [{ harness: "Claude", model: "claude-opus-5-5", effort: "medium" }],
		reviewers: [{ harness: "Codex", model: "gpt-6.2-sol", effort: "high" }],
	},
	fix: 9,
	incident: null,
	found: "customer",
	at: "2026-11-03T10:00:00.000Z",
	...extra,
});

describe("parseBreakage", () => {
	test("keeps a fix's breakage and an open or closed incident exactly", () => {
		for (const sent of [
			breakage(),
			breakage({ fix: null, incident: "https://alerts.example/1", culprit: null, found: "canary" }),
			breakage({ fix: null, incident: "deploy 42", found: null }),
			// A fix closing an incident.
			breakage({ incident: "deploy 42" }),
			// A leap day is a real one.
			breakage({ at: "2024-02-29T10:00:00Z" }),
			// What a line says past its finder, as the index reads it.
			breakage({ found: "reviewer", reviewer: "Pullfrog", severity: "high", replaces: 4 }),
			breakage({ reviewer: null, severity: null, replaces: null }),
		])
			expect(parseBreakage(JSON.parse(JSON.stringify(sent)))).toEqual(sent);
	});

	test.each([
		["neither fix nor incident", breakage({ fix: null }), "neither a fix nor an incident"],
		["a fix with no culprit", breakage({ culprit: null }), "names no culprit"],
		["a PR fixing itself", breakage({ fix: 5 }), "fixes itself"],
		["an unknown finder", breakage({ found: "luck" as never }), "how it was found"],
		["an incident spanning lines", breakage({ fix: null, incident: "a\nb" }), "spans lines"],
		["an unknown tier", breakage({ culprit: { ...breakage().culprit!, tier: "severe" as never } }), "tier"],
		[
			"an extra culprit field",
			breakage({ culprit: { ...breakage().culprit!, cost: 1 } as never }),
			"unknown field cost",
		],
		["a mixed-case repository", breakage({ repository: "Acme/proj" }), "lowercase"],
		["an impossible calendar day", breakage({ at: "2026-02-30T10:00:00Z" }), "when it was found"],
		["an unknown severity", breakage({ severity: "huge" as never }), "its severity"],
		["a reviewer under another finder", breakage({ found: "check", reviewer: "Pullfrog" }), "no reviewer finder"],
		["a fix in another repository", breakage({ fixRepository: "acme/app" } as never), "fixRepository"],
	])("refuses %s", (_, value, message) => {
		expect(() => parseBreakage(value)).toThrow(message);
	});

	test("an upload holds each breakage once, a fix's by culprit and fix and an incident's by ID", () => {
		const closed = breakage({ fix: null, incident: "i1" });
		const open = breakage({ fix: null, incident: "i1", culprit: null });
		expect(
			parseUpload({ repositoryId: 7, records: [], breakages: [breakage(), breakage({ fix: 10 }), closed] }).breakages,
		).toHaveLength(3);
		expect(() => parseUpload({ repositoryId: 7, records: [], breakages: [breakage(), breakage()] })).toThrow(
			"breakage twice",
		);
		expect(() => parseUpload({ repositoryId: 7, records: [], breakages: [closed, open] })).toThrow("breakage twice");
		// A fix closing the incident replaces it, so the two never travel together.
		expect(() =>
			parseUpload({ repositoryId: 7, records: [], breakages: [open, breakage({ incident: "i1" })] }),
		).toThrow("breakage twice");
	});
});

describe("wait log", () => {
	const env = (extra: NodeJS.ProcessEnv = {}) => ({ XDG_STATE_HOME: tempDir(), ...extra });
	const wait = {
		kind: "gate-run" as const,
		start: "2026-11-06T10:00:00.000Z",
		end: "2026-11-06T10:05:00.000Z",
		until: null,
	};

	test("logs only in an agent session, naming every session the environment does", () => {
		const outside = env();
		logWait(wait, { env: outside, cwd: "/w", now: Date.parse(wait.end) });
		expect(existsSync(waitsDirectory(outside))).toBe(false);
		const inside = env({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" });
		logWait(wait, { env: inside, cwd: "/w", now: Date.parse(wait.end) });
		expect(readWaits(0, inside)).toEqual([
			{
				...wait,
				sessions: [
					{ harness: "claude", session: "c1" },
					{ harness: "codex", session: "x1" },
				],
				directory: "/w",
			},
		]);
	});

	test("reads waits that ended since an instant, skipping and reporting a torn line wherever it sits", () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const e = env({ CODEX_THREAD_ID: "x1" });
			logWait(wait, { env: e, cwd: "/w", now: Date.parse(wait.end) });
			const later = { ...wait, start: "2026-11-07T10:00:00.000Z", end: "2026-11-07T10:05:00.000Z" };
			logWait(later, { env: e, cwd: "/w", now: Date.parse(later.end) });
			expect(readWaits(Date.parse("2026-11-07T00:00:00Z"), e).map((w) => w.end)).toEqual([later.end]);
			expect(stderr).not.toHaveBeenCalled();
			// A short write's fragment, last in the file.
			const today = join(waitsDirectory(e), "2026-11-07.jsonl");
			appendFileSync(today, '{"kind":"gate-r');
			expect(readWaits(0, e)).toHaveLength(2);
			expect(stderr).toHaveBeenLastCalledWith(`quest: skipped ${today}:3, not a wait quest logged\n`);
			// The next write starts on a fresh line, so the fragment sits between whole lines and costs only itself.
			logWait(later, { env: e, cwd: "/w", now: Date.parse(later.end) });
			stderr.mockClear();
			expect(readWaits(0, e)).toHaveLength(3);
			expect(stderr.mock.calls).toEqual([[`quest: skipped ${today}:3, not a wait quest logged\n`]]);
		} finally {
			stderr.mockRestore();
		}
	});

	test("logs a gate run as one line, which still reads beside the waits older gates logged", () => {
		const e = env({ CLAUDE_CODE_SESSION_ID: "c1" });
		const run = {
			kind: "gate" as const,
			command: "just check",
			start: "2026-11-06T10:00:00.000Z",
			admitted: null,
			end: "2026-11-06T10:05:00.000Z",
			cpu: null,
		};
		logWait(run, { env: e, cwd: "/w", now: Date.parse(run.end) });
		logWait(wait, { env: e, cwd: "/w", now: Date.parse(run.end) });
		expect(readWaits(0, e).map((w) => w.kind)).toEqual(["gate", "gate-run"]);
		appendFileSync(
			join(waitsDirectory(e), "2026-11-06.jsonl"),
			`${JSON.stringify({ ...run, cpu: -1, sessions: [], directory: "/w" })}\n`,
		);
		logWait(wait, { env: e, cwd: "/w", now: Date.parse(run.end) });
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			expect(readWaits(0, e).map((w) => w.kind)).toEqual(["gate", "gate-run", "gate-run"]);
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("2026-11-06.jsonl:5, not a wait"));
		} finally {
			stderr.mockRestore();
		}
	});

	test("drops days past what it keeps", () => {
		const e = env({ CODEX_THREAD_ID: "x1" });
		const dir = waitsDirectory(e);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "2026-01-01.jsonl"), "");
		writeFileSync(join(dir, "notes.txt"), "");
		logWait(wait, { env: e, cwd: "/w", now: Date.parse("2026-11-06T10:05:00Z") });
		expect(readdirSync(dir).sort()).toEqual(["2026-11-06.jsonl", "notes.txt"]);
	});

	test("a quest wait that ends on a merge or a dequeue waited on the merge queue", () => {
		expect(pullWaitKind("merged")).toBe("merge-queue");
		expect(pullWaitKind("removed_from_merge_queue")).toBe("merge-queue");
		expect(pullWaitKind("auto_merge_disabled")).toBe("merge-queue");
		expect(pullWaitKind("auto-merge:moved")).toBe("merge-queue");
		expect(pullWaitKind("checks:passed")).toBe("pull");
		expect(pullWaitKind(null)).toBe("pull");
	});
});

const line = (value: object) => `${JSON.stringify(value)}\n`;

describe("transcriptFacts", () => {
	test("reads a Claude transcript's quest skills in order and how long each question waited", () => {
		const path = join(tempDir(), "s.jsonl");
		const skill = (name: string, at: string, dir = "/x/.claude/skills/") =>
			line({
				type: "user",
				isMeta: true,
				isSidechain: true,
				timestamp: at,
				message: {
					content: [{ type: "text", text: `Base directory for this skill: ${dir}${name}` }],
				},
			});
		writeFileSync(
			path,
			line({ type: "summary" }) +
				skill("simplify", "2026-11-06T10:00:00Z") +
				skill("quest-start", "2026-11-06T10:01:00Z") +
				skill("quest-review", "2026-11-06T10:02:00Z") +
				skill("quest-run", "2026-11-06T10:02:30Z", "C:\\Users\\me\\.claude\\skills\\") +
				line({
					type: "assistant",
					timestamp: "2026-11-06T10:03:00Z",
					message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: {} }] },
				}) +
				line({
					type: "user",
					timestamp: "2026-11-06T10:13:00Z",
					message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "x" }] },
					toolUseResult: { questions: [], answers: {} },
				}) +
				// A question still open has no wait yet.
				line({
					type: "assistant",
					timestamp: "2026-11-06T10:20:00Z",
					message: { content: [{ type: "tool_use", id: "q2", name: "AskUserQuestion", input: {} }] },
				}),
		);
		expect(transcriptFacts("claude", [path])).toEqual({
			skills: ["quest-start", "quest-review", "quest-run"],
			questions: [
				{ start: Date.parse("2026-11-06T10:03:00Z"), end: Date.parse("2026-11-06T10:13:00Z"), blocking: true },
			],
			turns: [],
			delegated: false,
			prRefs: [],
			commands: [],
		});
	});

	test("times closed Codex turns and distinguishes asynchronous replies from blocking questions", () => {
		const path = join(tempDir(), "rollout.jsonl");
		const item = (at: string, payload: object) => line({ timestamp: at, type: "response_item", payload });
		const event = (at: string, type: string, turn_id: string) =>
			line({ timestamp: `2026-11-06T${at}Z`, type: "event_msg", payload: { type, turn_id } });
		writeFileSync(
			path,
			line({ timestamp: "2026-11-06T10:00:00Z", type: "session_meta", payload: { id: "t1" } }) +
				event("10:00:01", "task_started", "turn-1") +
				item("2026-11-06T10:00:01Z", {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "<skill><name>quest-iterate</name></skill>" }],
					internal_chat_message_metadata_passthrough: {
						content_item_metadata: [{ provenance: { type: "skills" } }],
					},
				}) +
				item("2026-11-06T10:01:00Z", {
					type: "function_call",
					name: "request_user_input",
					call_id: "c1",
					arguments: "{}",
				}) +
				item("2026-11-06T10:02:00Z", {
					type: "function_call_output",
					call_id: "c1",
					output: '{"answers":{}}',
				}) +
				item("2026-11-06T10:03:00Z", {
					type: "function_call",
					name: "request_user_input_async",
					call_id: "c2",
					arguments: "{}",
				}) +
				item("2026-11-06T10:03:01Z", {
					type: "function_call_output",
					call_id: "c2",
					output: '{"status":"sent"}',
				}) +
				item("2026-11-06T10:09:00Z", {
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: `<send_user_message_question_reply>${JSON.stringify([{ questionItemId: JSON.stringify(["x", "c2", 0]), answer: "A" }])}</send_user_message_question_reply>`,
						},
					],
				}) +
				event("10:09:01", "task_complete", "turn-1") +
				event("10:09:03", "task_started", "turn-2") +
				event("10:09:10", "turn_aborted", "turn-2") +
				event("10:10:00", "task_started", "turn-3") +
				// Killed mid-turn, then resumed, and killed again.
				item("2026-11-06T10:40:00Z", { type: "message", role: "assistant", content: [] }) +
				event("12:00:00", "task_started", "turn-4") +
				item("2026-11-06T12:05:00Z", { type: "message", role: "assistant", content: [] }),
		);
		expect(transcriptFacts("codex", [path])).toEqual({
			skills: ["quest-iterate"],
			questions: [
				{ start: Date.parse("2026-11-06T10:01:00Z"), end: Date.parse("2026-11-06T10:02:00Z"), blocking: true },
				{ start: Date.parse("2026-11-06T10:03:00Z"), end: Date.parse("2026-11-06T10:09:00Z"), blocking: false },
			],
			turns: [
				{ start: Date.parse("2026-11-06T10:00:01Z"), end: Date.parse("2026-11-06T10:09:01Z") },
				{ start: Date.parse("2026-11-06T10:09:03Z"), end: Date.parse("2026-11-06T10:09:10Z") },
				{ start: Date.parse("2026-11-06T10:10:00Z"), end: Date.parse("2026-11-06T10:40:00Z") },
				{ start: Date.parse("2026-11-06T12:00:00Z"), end: Date.parse("2026-11-06T12:05:00Z") },
			],
			delegated: false,
			prRefs: [],
			commands: [],
		});
	});

	test("extracts quest commands from Codex exec scripts", () => {
		const path = join(tempDir(), "codex.jsonl");
		writeFileSync(
			path,
			line({
				timestamp: "2026-11-06T10:00:00Z",
				type: "response_item",
				payload: {
					type: "custom_tool_call",
					name: "exec",
					call_id: "c1",
					input:
						'const r = await tools.exec_command({cmd:"quest records route --size M"});\nconst s = await tools.exec_command({cmd:"quest iterate 42"});',
				},
			}) +
				line({
					timestamp: "2026-11-06T10:01:00Z",
					type: "response_item",
					payload: { type: "custom_tool_call_output", call_id: "c1", output: "ok" },
				}),
		);
		expect(transcriptFacts("codex", [path])).toMatchObject({ commands: ["iterate"], prRefs: ["42"] });
	});

	test("Claude turns use completed stops, skip queued input, and start fresh on resume", () => {
		const path = join(tempDir(), "s.jsonl");
		const at = (n: number) => new Date(Date.UTC(2026, 10, 6, 10, n)).toISOString();
		const message = (n: number, content: unknown) => line({ type: "user", timestamp: at(n), message: { content } });
		const stop = (n: number) =>
			line({ type: "system", subtype: "stop_hook_summary", timestamp: at(n), preventedContinuation: false });
		writeFileSync(
			path,
			message(0, "prompt") +
				line({
					type: "user",
					isMeta: true,
					timestamp: at(1),
					message: { content: "Stop hook feedback: background work is still running" },
				}) +
				stop(1) +
				message(2, [{ type: "tool_result", tool_use_id: "id" }]) +
				line({
					type: "user",
					queueTranscriptOnly: true,
					timestamp: at(2),
					message: { content: "queued follow-up" },
				}) +
				stop(3) +
				message(8, "interrupted prompt") +
				message(9, "[Request interrupted by user]") +
				stop(10) +
				message(11, "unfinished prompt") +
				message(40, "resumed prompt") +
				stop(41) +
				message(42, "unfinished prompt"),
		);
		expect(transcriptFacts("claude", [path]).turns).toEqual([
			{ start: Date.parse(at(0)), end: Date.parse(at(3)) },
			{ start: Date.parse(at(40)), end: Date.parse(at(41)) },
		]);
	});

	test("a Claude turn no stop closed ends at its last response or tool result, before the next prompt", () => {
		const path = join(tempDir(), "s.jsonl");
		const at = (n: number) => new Date(Date.UTC(2026, 10, 6, 10, n)).toISOString();
		const record = (n: number, type: string, content: unknown, extra = {}) =>
			line({ type, timestamp: at(n), message: { content }, ...extra });
		writeFileSync(
			path,
			record(0, "user", "sub-agent prompt", { isSidechain: true, isMeta: true }) +
				record(1, "assistant", [{ type: "tool_use", id: "a", name: "Bash", input: {} }], { isSidechain: true }) +
				record(4, "user", [{ type: "tool_result", tool_use_id: "a", content: "done" }], { isSidechain: true }) +
				record(5, "assistant", [{ type: "text", text: "finished" }], { isSidechain: true }) +
				// Its parent's follow-up, marked meta like the prompt.
				record(20, "user", "follow-up", { isSidechain: true, isMeta: true }) +
				record(21, "assistant", [{ type: "tool_use", id: "b", name: "Bash", input: {} }], { isSidechain: true }) +
				record(22, "user", "a reminder", { isSidechain: true, isMeta: true }) +
				record(23, "user", [{ type: "tool_result", tool_use_id: "b", content: "ok" }], { isSidechain: true }) +
				// Neither harness notes nor the next prompt extend the turn.
				record(24, "user", "a reminder", { isSidechain: true, isMeta: true }) +
				record(30, "user", "interrupted later") +
				record(33, "assistant", [{ type: "text", text: "working" }]) +
				record(50, "user", "[Request interrupted by user]") +
				record(51, "assistant", [{ type: "text", text: "outside any turn" }]) +
				record(55, "user", "last prompt") +
				record(57, "assistant", [{ type: "text", text: "done" }]),
		);
		expect(transcriptFacts("claude", [path]).turns).toEqual([
			{ start: Date.parse(at(0)), end: Date.parse(at(5)) },
			{ start: Date.parse(at(20)), end: Date.parse(at(23)) },
			{ start: Date.parse(at(30)), end: Date.parse(at(33)) },
			{ start: Date.parse(at(55)), end: Date.parse(at(57)) },
		]);
	});

	test("Antigravity turns run from each user input to the last step before the next", () => {
		const path = join(tempDir(), "transcript.jsonl");
		const at = (n: number) => `2026-11-06T10:${String(n).padStart(2, "0")}:00Z`;
		const step = (n: number, type: string) => line({ type, created_at: at(n), content: "x" });
		writeFileSync(
			path,
			step(0, "USER_INPUT") +
				step(1, "PLANNER_RESPONSE") +
				step(3, "GENERIC") +
				step(20, "USER_INPUT") +
				step(22, "PLANNER_RESPONSE"),
		);
		expect(transcriptFacts("agy", [path]).turns).toEqual([
			{ start: Date.parse(at(0)), end: Date.parse(at(3)) },
			{ start: Date.parse(at(20)), end: Date.parse(at(22)) },
		]);
	});

	test("Claude empty polls are responses that only looked at a running command's output and saw nothing new", () => {
		const path = join(tempDir(), "s.jsonl");
		const at = (n: number) => new Date(Date.UTC(2026, 10, 6, 10, n)).toISOString();
		const output = (task: string) => `/tmp/claude-1/-w/s/tasks/${task}.output`;
		const usage = { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 30, output_tokens: 9 };
		let n = 0;
		/** One response, a line per tool call as Claude Code writes them, and the calls' results. */
		const respond = (minute: number, ...calls: [name: string, input: object, result: string][]) => {
			const id = `msg-${n++}`;
			const blocks = calls.map(([name, input], i) => ({ type: "tool_use", id: `${id}-${i}`, name, input }));
			return (
				blocks
					.map((block) => line({ type: "assistant", timestamp: at(minute), message: { id, usage, content: [block] } }))
					.join("") +
				calls
					.map(([, , content], i) =>
						line({
							type: "user",
							timestamp: at(minute),
							message: { content: [{ type: "tool_result", tool_use_id: `${id}-${i}`, content }] },
						}),
					)
					.join("")
			);
		};
		const bash = (command: string, result: string): [string, object, string] => ["Bash", { command }, result];
		const none = "(Bash completed with no output)";
		const read = () =>
			transcriptFacts("claude", [path], { start: Date.parse(at(1)), end: Date.parse(at(59)) }).emptyPolls;
		writeFileSync(path, respond(0, bash(`cat ${output("old")}`, none)));
		expect(read()).toBeUndefined();
		appendFileSync(
			path,
			respond(1, bash(`cat ${output("a")}`, "building")) +
				// Other work, alone or beside a poll, and a filter that may hide output.
				respond(2, bash("just check", none)) +
				respond(3, bash(`cat ${output("b")}`, none), bash("just check", "ok")) +
				respond(4, bash(`cat ${output("b")}; git status`, none)) +
				respond(5, bash(`grep error ${output("b")}`, none)) +
				// A finished command's log, reread.
				respond(6, bash(`cat ${output("c")}`, "ok\n[exited with code 0]")) +
				respond(7, bash(`cat ${output("c")}`, "ok\n[exited with code 0]")),
		);
		expect(read()).toEqual({ turns: 0, tokens: 0 });
		appendFileSync(
			path,
			respond(8, bash(`sleep 60; tail -n 40 ${output("a")} 2>/dev/null`, "building")) +
				respond(9, bash(`sleep 5 && cat ${output("d")} | tail -5`, none)) +
				respond(10, [
					"Read",
					{ file_path: output("e") },
					"<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
				]) +
				respond(11, bash(`cat ${output("d")}`, none), bash(`cat ${output("e")}`, none)) +
				respond(12, bash(`cat ${output("a")}`, "building\nlinking")),
		);
		expect(read()).toEqual({ turns: 4, tokens: 4 * 33 });
	});
});

describe("buildRecords", () => {
	const at = (time: string) => Date.parse(`2026-11-06T${time}Z`);
	const session = (id: string, extra: Partial<Session> = {}): Session => ({
		host: null,
		harness: "claude",
		id,
		parent: null,
		review: false,
		cwd: "/w",
		repositories: ["acme/proj"],
		branches: [],
		start: at("10:00:00"),
		end: at("12:00:00"),
		models: [{ model: "m", effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost: 1, complete: true }],
		cost: 1,
		complete: true,
		skippedLines: 0,
		deferredBytes: 0,
		files: [],
		...extra,
	});
	const pull = (number: number, branch: string, created: string): Pull => ({
		number,
		url: `https://github.com/acme/proj/pull/${number}`,
		branch,
		repository: "acme/proj",
		state: "open",
		created: at(created),
		closed: null,
		body: "",
	});
	const logged = (kind: SessionWait["kind"], start: string, sessions: string[], directory = "/w"): LoggedWait => ({
		kind,
		start: `2026-11-06T${start}.000Z`,
		end: `2026-11-06T${start.replace(/:\d\d$/, ":59")}.000Z`,
		until: null,
		sessions: sessions.map((s) => ({ harness: "claude", session: s })),
		directory,
	});

	test("Codex records charge idle responses once within the priced window, including cache reads once", () => {
		const path = join(tempDir(), "rollout.jsonl");
		const poll = (id: string, text: string, chars = "", time = "10:10:00") => {
			const timestamp = new Date(at(time)).toISOString();
			const item = (payload: object) =>
				line({ timestamp, type: "response_item", payload: { call_id: id, ...payload } });
			return (
				item({
					type: "custom_tool_call",
					name: "exec",
					input: `const r = await tools.write_stdin({session_id:42,chars:"${chars}",yield_time_ms:1000}); text(${text.startsWith("{") ? "JSON.stringify(r)" : "r.output"});`,
				}) +
				line({
					timestamp,
					type: "token_usage_record",
					payload: { response_id: id, usage: { input_tokens: 20, cached_input_tokens: 15 } },
				}) +
				item({
					type: "custom_tool_call_output",
					output: [
						{ type: "input_text", text: "Script completed\nWall time 5.0 seconds\nOutput:\n" },
						{ type: "input_text", text },
					],
				}) +
				line({ timestamp, type: "event_msg", payload: { type: "token_count" } })
			);
		};
		const idle = JSON.stringify({ session_id: 42, output: "" });
		const local = session("local", { harness: "codex", files: [path] });
		const read = () =>
			parseRecord(
				buildRecords({
					repository: "acme/proj",
					sessions: [local],
					own: new Map(),
					reviewers: new Set(),
					waits: [],
					emit: new Set([local]),
					since: 0,
				}).get(local),
			);
		writeFileSync(
			path,
			poll("old", idle, "", "09:59:00") +
				poll("input", idle, "y") +
				poll("progress", "working") +
				poll("exit", '{"exit_code":0,"output":""}'),
		);
		expect(read().emptyPolls).toEqual({ turns: 0, tokens: 0 });
		appendFileSync(path, poll("blank", "") + poll("running", idle) + poll("running", idle) + poll("unknown", ""));
		expect(read().emptyPolls).toEqual({ turns: 2, tokens: 40 });
	});

	test("ad-hoc investigations are interactive while quest writers implement before opening a PR", () => {
		const ops = session("ops");
		const writer = session("writer", {
			branches: [{ name: "quest/m0/a", first: at("10:00:00"), last: at("10:01:00") }],
		});
		const helper = session("helper", { parent: "writer" });
		const sessions = [ops, writer, helper];
		const records = buildRecords({
			repository: "acme/proj",
			sessions,
			own: new Map(),
			reviewers: new Set(),
			waits: [],
			emit: new Set(sessions),
			since: 0,
		});
		expect(parseRecord(records.get(ops))).toMatchObject({ role: "interactive", pulls: [] });
		expect(parseRecord(records.get(writer))).toMatchObject({ role: "implementing", pulls: [] });
		expect(records.get(helper)?.role).toBe("implementing");
	});

	test("a coordinator shares its sub-agents' PRs, and a helper sub-agent its parent's", () => {
		const coordinator = session("run");
		const a = session("a", { parent: "run", cwd: "/w/.worktrees/a", start: at("10:10:00"), end: at("10:50:00") });
		const b = session("b", { parent: "run", cwd: "/w/.worktrees/b", start: at("10:20:00"), end: at("11:00:00") });
		const helper = session("h", { parent: "a", start: at("10:15:00"), end: at("10:16:00") });
		const loose = session("loose", {
			branches: [{ name: "quest-plan/x", first: at("10:00:00"), last: at("10:01:00") }],
		});
		const p1 = pull(1, "quest/m0/a", "10:30:00");
		const p2 = pull(2, "quest/m0/b", "10:05:00");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [coordinator, a, b, helper, loose],
			own: new Map([
				[a, p1],
				[b, p2],
			]),
			reviewers: new Set(),
			waits: [
				logged("gate-run", "10:40:00", ["run"], "/w/.worktrees/a/src"),
				logged("gate-queue", "10:25:00", ["run"], "/w"),
				logged("pull", "10:30:00", ["run"], "/w/.worktrees"),
				// Outside any session's window that is running there, it stays with the coordinator.
				logged("gate-run", "11:30:00", ["run"], "/w/.worktrees/b"),
			],
			emit: new Set([coordinator, a, b, helper, loose]),
			since: 0,
		});
		const of = (s: Session) => records.get(s)!;
		expect(of(coordinator)).toMatchObject({ pulls: [1, 2], role: "coordinating", branch: null, quest: null });
		expect(of(a)).toMatchObject({ pulls: [1], role: "implementing", branch: "quest/m0/a", quest: "quest/m0/a.md" });
		expect(of(b)).toMatchObject({ pulls: [2], role: "iterating" });
		expect(of(helper)).toMatchObject({ pulls: [1], role: "implementing", parent: "a" });
		expect(of(loose)).toMatchObject({ pulls: [], role: "planning", branch: "quest-plan/x", quest: null });
		expect(of(a).waits!.map((w) => w.kind)).toEqual(["gate-run"]);
		expect(of(b).waits).toEqual([]);
		// Two sub-agents are running where the wait ran, so the coordinator keeps it.
		expect(of(coordinator).waits!.map((w) => [w.kind, w.start.slice(11, 16)])).toEqual([
			["gate-queue", "10:25"],
			["pull", "10:30"],
			["gate-run", "11:30"],
		]);
	});

	test("a Codex session counts toward the PR of a branch its kept start noted after it started", () => {
		// Its rollout names only the branch it started on; Quest's stop hook and `quest start` noted the rest.
		const began = [{ name: "t3code/x", first: at("10:00:00"), last: at("10:00:00") }];
		const writer = session("w", { harness: "codex", branches: began });
		const planner = session("p", { harness: "codex", branches: began });
		const p1 = pull(1, "quest/m0/a", "10:30:00");
		const kept = (s: Session) => ({
			origin: "acme/proj",
			repositories: ["acme/proj"],
			branch: "t3code/x",
			branches: [
				...began,
				{ name: s === writer ? "quest/m0/a" : "quest-plan/x", first: at("10:10:00"), last: at("10:50:00") },
			],
		});
		const build = (started?: (harness: string, session: string) => ReturnType<typeof kept> | null) =>
			sessionRecords({
				repository: "acme/proj",
				sessions: [writer, planner],
				evidence: [writer, planner],
				pulls: [p1],
				waits: [],
				emit: new Set([writer, planner]),
				since: 0,
				started,
			});
		const records = build((_harness, id) => kept(id === "w" ? writer : planner));
		expect(records.get(writer)).toMatchObject({ pulls: [1], role: "implementing", branch: "quest/m0/a" });
		expect(records.get(planner)).toMatchObject({ pulls: [], role: "planning", branch: "quest-plan/x" });
		// Without them, neither names more than the branch it started on.
		const without = build();
		expect(without.get(writer)).toMatchObject({ pulls: [], branch: "t3code/x" });
		expect(without.get(planner)).toMatchObject({ pulls: [], branch: "t3code/x" });
	});

	test("reviewers, skills, and the innermost of several sessions a wait names", () => {
		const transcript = join(tempDir(), "t.jsonl");
		writeFileSync(
			transcript,
			line({
				type: "user",
				isMeta: true,
				timestamp: "2026-11-06T10:00:00Z",
				message: { content: [{ type: "text", text: "Base directory for this skill: /s/quest-merge" }] },
			}),
		);
		const merger = session("m", { files: [transcript] });
		const reviewer = session("r", { harness: "codex", start: at("10:30:00") });
		const remote = session("far", { host: "box" });
		const p = pull(3, "quest/m0/c", "09:00:00");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [merger, reviewer, remote],
			own: new Map([
				[merger, p],
				[reviewer, p],
				[remote, p],
			]),
			reviewers: new Set(["r", "far"]),
			waits: [
				{
					...logged("gate-run", "10:40:00", []),
					sessions: [
						{ harness: "claude", session: "m" },
						{ harness: "codex", session: "r" },
					],
				},
			],
			since: 0,
		});
		expect(records.get(merger)).toMatchObject({ role: "merging", waits: [] });
		expect(records.get(remote)!.role).toBe("reviewing");
		expect(records.get(reviewer)!.role).toBe("reviewing");
		expect(records.get(reviewer)!.waits!.map((w) => w.kind)).toEqual(["gate-run"]);
		expect(records.get(remote)!.waits).toBeNull();
		for (const r of records.values()) expect(parseRecord(JSON.parse(JSON.stringify(r)))).toEqual(r);
	});

	test("brainstorm-only sessions stay out of iteration spend, while follow-on skills or new PRs take their workflow role", () => {
		const dir = tempDir();
		const writeSkills = (name: string, skills: string[]) => {
			const file = join(dir, `${name}.jsonl`);
			writeFileSync(
				file,
				skills
					.map((skill, i) =>
						line({
							type: "user",
							isMeta: true,
							timestamp: `2026-11-06T10:0${i}:00Z`,
							message: {
								content: [{ type: "text", text: `Base directory for this skill: /s/${skill}` }],
							},
						}),
					)
					.join(""),
			);
			return file;
		};
		const readonly = session("ro", { start: at("10:00:00"), files: [writeSkills("ro", ["quest-brainstorm"])] });
		const iterated = session("it", {
			start: at("10:00:00"),
			files: [writeSkills("it", ["quest-brainstorm", "quest-iterate"])],
		});
		const started = session("st", {
			start: at("10:00:00"),
			files: [writeSkills("st", ["quest-brainstorm", "quest-start"])],
		});
		const opened = session("op", { start: at("08:00:00"), files: [writeSkills("op", ["quest-brainstorm"])] });
		const delegate = (name: string) => {
			appendFileSync(
				join(dir, `${name}.jsonl`),
				line({
					type: "assistant",
					timestamp: "2026-11-06T10:30:00Z",
					message: {
						content: [{ type: "tool_use", id: "d1", name: "mcp__t3-code__delegate_task", input: {} }],
					},
				}),
			);
		};
		// Every brainstorm delegates its second source, which makes it no coordinator.
		const paired = session("pa", { start: at("10:00:00"), files: [writeSkills("pa", ["quest-brainstorm"])] });
		const ran = session("rn", { start: at("10:00:00"), files: [writeSkills("rn", ["quest-brainstorm", "quest-run"])] });
		for (const name of ["pa", "rn"]) delegate(name);
		const existing = pull(3, "quest/m0/c", "09:00:00");
		const created = pull(4, "feat/spike", "09:00:00");
		const records = buildRecords({
			repository: "acme/proj",
			emit: new Set([readonly, iterated, started, opened, paired, ran]),
			sessions: [readonly, iterated, started, opened, paired, ran],
			own: new Map([
				[readonly, existing],
				[iterated, existing],
				[started, existing],
				[opened, created],
			]),
			reviewers: new Set(),
			waits: [],
			since: 0,
		});
		expect(records.get(readonly)!.role).toBe("planning");
		expect(records.get(iterated)!.role).toBe("iterating");
		expect(records.get(started)!.role).toBe("implementing");
		expect(records.get(opened)!.role).toBe("implementing");
		expect(records.get(paired)!.role).toBe("planning");
		expect(records.get(ran)!.role).toBe("coordinating");
	});

	test("a sub-agent known to be in another repository keeps out of its parent's PR", () => {
		const parent = session("p");
		const here = session("h", { parent: "p" });
		const elsewhere = session("e", { parent: "p" });
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [parent, here, elsewhere],
			own: new Map([[parent, pull(1, "quest/m0/a", "09:00:00")]]),
			known: (s) => (s === elsewhere ? ["acme/other"] : s === here ? null : ["acme/proj"]),
			reviewers: new Set(),
			waits: [],
			since: 0,
		});
		expect(records.get(here)!.pulls).toEqual([1]);
		expect(records.has(elsewhere)).toBe(false);
	});

	test("without emit, only sessions on a PR get a record", () => {
		const on = session("on");
		const off = session("off");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [on, off],
			own: new Map([[on, pull(1, "quest/m0/a", "09:00:00")]]),
			reviewers: new Set(),
			waits: [],
			since: 0,
		});
		expect([...records.keys()]).toEqual([on]);
	});

	test("a session with no ID keeps its PR, and a wait begun before the window still counts", () => {
		const anonymous = { ...session("x"), id: null };
		// Its first request in the window comes after the wait ended.
		const named = session("n", { start: at("10:45:00") });
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [anonymous, named],
			own: new Map([
				[anonymous, pull(1, "quest/m0/a", "09:00:00")],
				[named, pull(1, "quest/m0/a", "09:00:00")],
			]),
			reviewers: new Set(),
			// Begun at 10:10, before the window opened at 10:20 and before the session's first request in it.
			waits: [{ ...logged("pull", "10:10:00", ["n"]), end: "2026-11-06T10:40:00.000Z" }],
			since: at("10:20:00"),
		});
		expect(records.get(anonymous)).toMatchObject({ session: null, pulls: [1] });
		expect(records.get(named)!.waits!.map((w) => w.kind)).toEqual(["pull"]);
	});

	test("a gate run gives its queue and run waits and a gated entry, and no record measures shell calls", () => {
		const main = session("s");
		const sub = session("sub", { parent: "s", start: at("10:05:00") });
		const remote = session("r", { host: "box" });
		const gate = (start: string, admitted: string | null, end: string, cpu: number | null): LoggedWait => ({
			kind: "gate",
			command: "just check",
			start: `2026-11-06T${start}.000Z`,
			admitted: admitted && `2026-11-06T${admitted}.000Z`,
			end: `2026-11-06T${end}.000Z`,
			cpu,
			sessions: [{ harness: "claude", session: "s" }],
			directory: "/elsewhere",
		});
		const input: Parameters<typeof buildRecords>[0] = {
			repository: "acme/proj",
			sessions: [main, sub, remote],
			own: new Map([
				[main, pull(1, "quest/m0/a", "09:00:00")],
				[remote, pull(1, "quest/m0/a", "09:00:00")],
			]),
			reviewers: new Set(),
			waits: [gate("10:20:00", "10:21:00", "10:30:00", 1500), gate("10:40:00", null, "10:41:00", null)],
			since: at("10:00:00"),
		};
		const records = buildRecords(input);
		const of = (s: Session) => records.get(s)!;
		expect(of(main).waits!.map((w) => [w.kind, w.start.slice(11, 16), w.end.slice(11, 16)])).toEqual([
			["gate-queue", "10:20", "10:21"],
			["gate-run", "10:21", "10:30"],
			["gate-queue", "10:40", "10:41"],
		]);
		expect(of(main).gated).toEqual([
			{
				command: "just check",
				start: "2026-11-06T10:20:00.000Z",
				admitted: "2026-11-06T10:21:00.000Z",
				end: "2026-11-06T10:30:00.000Z",
				cpu: 1500,
			},
			{
				command: "just check",
				start: "2026-11-06T10:40:00.000Z",
				admitted: null,
				end: "2026-11-06T10:41:00.000Z",
				cpu: null,
			},
		]);
		expect(of(sub)).toMatchObject({ gated: [], shell: null });
		expect(of(main).shell).toBeNull();
		expect(of(remote)).toMatchObject({ gated: null, shell: null });
		expect(() => parseRecord(JSON.parse(JSON.stringify(of(main))))).not.toThrow();
	});

	test("a person's wait is windowed, and an unreadable transcript leaves waits unknown", () => {
		const transcript = join(tempDir(), "t.jsonl");
		const ask = (id: string, asked: string, answered: string) =>
			line({
				type: "assistant",
				timestamp: `2026-11-06T${asked}Z`,
				message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: {} }] },
			}) +
			line({
				type: "user",
				timestamp: `2026-11-06T${answered}Z`,
				message: { content: [{ type: "tool_result", tool_use_id: id }] },
			});
		writeFileSync(transcript, ask("q1", "08:00:00", "08:30:00") + ask("q2", "10:10:00", "10:20:00"));
		const asked = session("asked", { files: [transcript] });
		const broken = join(tempDir(), "b.jsonl");
		writeFileSync(broken, '{"type":"assistant","AskUserQuestion" not json\n{"type":"summary"}\n');
		const skipped = session("skipped", { files: [broken], skippedLines: 1, complete: false });
		const p = pull(1, "quest/m0/a", "09:00:00");
		const input = {
			repository: "acme/proj",
			sessions: [asked, skipped],
			own: new Map([
				[asked, p],
				[skipped, p],
			]),
			reviewers: new Set<string>(),
			waits: [],
			since: at("09:00:00"),
		};
		const records = buildRecords(input);
		expect(records.get(asked)!.waits).toEqual([
			{ kind: "person", start: "2026-11-06T10:10:00.000Z", end: "2026-11-06T10:20:00.000Z", until: null },
		]);
		expect(records.get(skipped)!.waits).toBeNull();
		// A line token-max read but quest cannot is a shape quest does not know.
		const unknown = { ...skipped, skippedLines: 0 };
		expect(() => buildRecords({ ...input, sessions: [unknown], own: new Map([[unknown, p]]) })).toThrow("not JSON");
	});

	test("a branch-only pin keeps planning, implementing, and iterating roles", () => {
		const plan = session("plan", { harness: "agy", start: at("10:00:00") });
		const impl = session("impl", { harness: "agy", start: at("10:00:00") });
		const iter = session("iter", { harness: "agy", start: at("10:40:00") });
		const pr = pull(10, "quest/m1/audit", "10:30:00");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [plan, impl, iter],
			own: new Map([
				[impl, pr],
				[iter, pr],
			]),
			pins: new Map([
				["agy\0plan", { pull: null, branch: "quest-import/issue-1", origin: "acme/proj" }],
				["agy\0impl", { pull: null, branch: "quest/m1/audit", origin: "acme/proj" }],
				["agy\0iter", { pull: null, branch: "quest/m1/audit", origin: "acme/proj" }],
			]),
			reviewers: new Set(),
			waits: [],
			emit: new Set([plan, impl, iter]),
			since: 0,
		});
		expect(records.get(plan)).toMatchObject({ role: "planning", branch: "quest-import/issue-1" });
		expect(records.get(impl)).toMatchObject({ role: "implementing", pulls: [10] });
		expect(records.get(iter)).toMatchObject({ role: "iterating", pulls: [10] });
	});

	test("Codex delegate_task sessions and Antigravity transcript.jsonl coordinators classify as coordinating", () => {
		const dir = tempDir();
		const codexLog = join(dir, "codex.jsonl");
		writeFileSync(
			codexLog,
			`${JSON.stringify({
				timestamp: "2026-11-06T10:05:00.000Z",
				type: "response_item",
				payload: { type: "function_call", name: "delegate_task", call_id: "c1", arguments: "{}" },
			})}\n`,
		);
		const agySkillLog = join(dir, "agy-skill.jsonl");
		writeFileSync(
			agySkillLog,
			`${JSON.stringify({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				tool_calls: [{ name: "run_command", args: { CommandLine: '"quest skill yolo"' } }],
			})}\n`,
		);

		const agyDelegateLog = join(dir, "agy-delegate.jsonl");
		writeFileSync(
			agyDelegateLog,
			`${JSON.stringify({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				tool_calls: [{ name: "mcp_t3-code_delegate_task", args: { task: '"run"' } }],
			})}\n`,
		);

		const codexCoord = session("c-coord", { harness: "codex", files: [codexLog] });
		const agySkillCoord = session("a-skill", { harness: "agy", files: [agySkillLog] });
		const agyDelCoord = session("a-del", { harness: "agy", files: [agyDelegateLog] });
		// A session that owns a PR or sits on a PR-less `quest/` branch still classifies as implementing.
		const codexWriter = session("c-writer", { harness: "codex", files: [codexLog], start: at("10:00:00") });
		const questBranchDelegator = session("c-quest-branch", {
			harness: "codex",
			files: [codexLog],
			branches: [{ name: "quest/m0/wip", first: at("10:00:00"), last: at("10:10:00") }],
		});
		const pr = pull(20, "quest/m0/x", "10:30:00");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [codexCoord, agySkillCoord, agyDelCoord, codexWriter, questBranchDelegator],
			own: new Map([[codexWriter, pr]]),
			reviewers: new Set(),
			waits: [],
			emit: new Set([codexCoord, agySkillCoord, agyDelCoord, codexWriter, questBranchDelegator]),
			since: 0,
		});
		expect(records.get(codexCoord)).toMatchObject({ role: "coordinating", pulls: [] });
		expect(records.get(agySkillCoord)).toMatchObject({ role: "coordinating", pulls: [], waits: null });
		expect(records.get(agySkillCoord)!.turns).toBeUndefined();
		expect(records.get(agyDelCoord)).toMatchObject({ role: "coordinating", pulls: [], waits: null });
		expect(records.get(codexWriter)).toMatchObject({ role: "implementing", pulls: [20] });
		expect(records.get(questBranchDelegator)).toMatchObject({ role: "implementing", pulls: [] });
	});

	test("a coordinator keeps its workers' targets when it runs a separate review", () => {
		const worker = (id: string, cmd: string, extra: Partial<Session> = {}) => {
			const path = join(tempDir(), "worker.jsonl");
			writeFileSync(
				path,
				line({
					type: "response_item",
					payload: {
						type: "function_call",
						name: "shell",
						arguments: JSON.stringify({ command: ["sh", "-c", cmd] }),
					},
				}),
			);
			return session(id, { harness: "codex", files: [path], ...extra });
		};
		const parent = worker("parent", "quest review --pr 30");
		const iter = worker("iter", "quest iterate 21", { parent: "parent" });
		const start = worker("start", "quest ready 22", {
			parent: "parent",
			branches: [{ name: "quest/m0/y", first: at("10:00:00"), last: at("10:40:00") }],
		});
		const sessions = [parent, iter, start];
		const records = sessionRecords({
			repository: "acme/proj",
			sessions,
			evidence: sessions,
			pulls: [pull(21, "quest/m0/x", "09:30:00"), pull(22, "quest/m0/y", "10:30:00"), pull(30, "other", "09:00:00")],
			waits: [],
			since: 0,
			emit: new Set(sessions),
		});
		expect(records.get(parent)).toMatchObject({ role: "coordinating", pulls: [21, 22] });
		expect(records.get(iter)).toMatchObject({ role: "iterating", pulls: [21] });
		expect(records.get(start)).toMatchObject({ role: "implementing", pulls: [22] });
	});

	test.each([
		["quest ready 21 && quest iterate 21", "iterating", [21]],
		["quest iterate --takeover 21", "iterating", [21]],
		["quest iterate --takeover-ended 21", "iterating", [21]],
		["quest iterate 21 token --hand-off", "interactive", []],
		["quest iterate 21; quest ready 99", "iterating", []],
		["quest review --size 5 --pr=https://github.com/Acme/Proj/pull/21", "reviewing", [21]],
		["quest ready 21", "reviewing", [21]],
		["quest skill plan; quest ready 21", "planning", [21]],
		["quest start quest/m0/x.md", "implementing", []],
		["quest review --base origin/main", "reviewing", []],
		["quest iterate 21; quest review --base origin/main; quest ready 21", "iterating", [21]],
		["quest skill review; quest iterate 21; quest ready 21", "reviewing", [21]],
		["quest iterate https://github.com/else/proj/pull/21", "iterating", []],
		["echo 'quest iterate 21'", "interactive", []],
	] as const)("detached Codex command %s", (cmd, role, pulls) => {
		const path = join(tempDir(), "rollout.jsonl");
		writeFileSync(
			path,
			line({
				type: "response_item",
				payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd }) },
			}),
		);
		const s = session("worker", { harness: "codex", files: [path] });
		const build = () =>
			sessionRecords({
				repository: "acme/proj",
				sessions: [s],
				evidence: [s],
				pulls: [pull(21, "quest/m0/x", "10:30:00")],
				waits: [],
				since: 0,
				emit: new Set([s]),
			}).get(s);
		expect(build()).toMatchObject({ role, pulls });
		s.repositories = ["other/project"];
		expect(build()?.pulls).toEqual([]);
	});
});
