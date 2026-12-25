import { describe, expect, test, vi } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BreakageRecord,
	parseBreakage,
	parseRecord,
	parseUpload,
	parseWorkerUpload,
	type Role,
	type SessionRecord,
	type SessionWait,
} from "@kixel-ai/quest-core";
import { type LoggedWait, logWait, pullWaitKind, readWaits, waitsDirectory } from "../src/pr/waits";
import { buildRecords } from "../src/telemetry/records";
import { type Pull, type Session, sessionRecords } from "../src/telemetry/sessions";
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
		["a rules version that is no text", record({ rulesVersion: 1 as never }), "rulesVersion"],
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
			"waits[0].until is set",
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
		[
			"a breaker verdict on another role",
			record({ breakerVerdict: "clean" }),
			"breakerVerdict is set on role implementing",
		],
		[
			"an unknown breaker verdict",
			record({ role: "breaking", breakerVerdict: "flaky" as never }),
			"breakerVerdict is not one of",
		],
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
		expect(() => parseUpload({ repositoryId: 7, records: [] })).toThrow("breakages is missing");
		// The repository ID is the sender's resolution of the one repository the upload names.
		expect(() => parseUpload({ records: [], breakages: [] })).toThrow("repositoryId");
		expect(() => parseUpload({ ...upload([]), repositoryId: 0 })).toThrow("repositoryId");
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
		["an unknown finder", breakage({ found: "luck" as never }), "found is not one of"],
		["an incident spanning lines", breakage({ fix: null, incident: "a\nb" }), "spans lines"],
		["an unknown tier", breakage({ culprit: { ...breakage().culprit!, tier: "severe" as never } }), "tier"],
		[
			"an extra culprit field",
			breakage({ culprit: { ...breakage().culprit!, cost: 1 } as never }),
			"unknown field cost",
		],
		["a mixed-case repository", breakage({ repository: "Acme/proj" }), "lowercase"],
		["an impossible calendar day", breakage({ at: "2026-02-30T10:00:00Z" }), "at is not a day"],
		["an unknown severity", breakage({ severity: "huge" as never }), "severity is not one of"],
		["a reviewer under another finder", breakage({ found: "check", reviewer: "Pullfrog" }), "reviewer is set without"],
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
			"breakages[1] appears twice",
		);
		expect(() => parseUpload({ repositoryId: 7, records: [], breakages: [closed, open] })).toThrow(
			"breakages[1] appears twice",
		);
		// A fix closing the incident replaces it, so the two never travel together.
		expect(() =>
			parseUpload({ repositoryId: 7, records: [], breakages: [open, breakage({ incident: "i1" })] }),
		).toThrow("breakages[1] appears twice");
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

	test("an Antigravity session's logged waits reach its uploaded record", () => {
		const env = { XDG_STATE_HOME: tempDir(), ANTIGRAVITY_CONVERSATION_ID: "a1" };
		const wait = { start: "2026-11-06T10:10:00.000Z", end: "2026-11-06T10:20:00.000Z" };
		const run = { kind: "gate" as const, command: "just check", ...wait, admitted: wait.start, cpu: null };
		logWait({ kind: "pull", ...wait, until: "checks:passed" }, { env, cwd: "/w", now: at("10:20:00") });
		logWait(run, { env, cwd: "/w", now: at("10:20:00") });
		const agy = session("a1", { harness: "agy" });
		const idle = session("a2", { harness: "agy" });
		const remote = session("a3", { harness: "agy", host: "elsewhere" });
		const sessions = [agy, idle, remote];
		const records = buildRecords({
			repository: "acme/proj",
			sessions,
			own: new Map(),
			waits: readWaits(0, env),
			emit: new Set(sessions),
			since: 0,
		});
		const { waits, gated } = parseRecord(records.get(agy));
		expect(waits!.map(({ kind, until }) => [kind, until])).toEqual([
			["pull", "checks:passed"],
			["gate-queue", null],
			["gate-run", null],
		]);
		expect(gated).toHaveLength(1);
		expect(records.get(idle)!.waits).toEqual([]);
		expect(records.get(remote)!.waits).toBeNull();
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

	test("reviewers, and the innermost of several sessions a wait names", () => {
		const outer = session("m", { start: at("08:00:00") });
		const reviewer = session("r", { harness: "codex", start: at("10:30:00"), review: true });
		const remote = session("far", { host: "box", review: true });
		const p = pull(3, "quest/m0/c", "09:00:00");
		const records = buildRecords({
			repository: "acme/proj",
			sessions: [outer, reviewer, remote],
			own: new Map([
				[outer, p],
				[reviewer, p],
				[remote, p],
			]),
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
		expect(records.get(outer)).toMatchObject({ role: "implementing", waits: [] });
		expect(records.get(remote)!.role).toBe("reviewing");
		expect(records.get(reviewer)!.role).toBe("reviewing");
		expect(records.get(reviewer)!.waits!.map((w) => w.kind)).toEqual(["gate-run"]);
		expect(records.get(remote)!.waits).toBeNull();
		for (const r of records.values()) expect(parseRecord(JSON.parse(JSON.stringify(r)))).toEqual(r);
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
			waits: [],
			emit: new Set([plan, impl, iter]),
			since: 0,
		});
		expect(records.get(plan)).toMatchObject({ role: "planning", branch: "quest-import/issue-1" });
		expect(records.get(impl)).toMatchObject({ role: "implementing", pulls: [10] });
		expect(records.get(iter)).toMatchObject({ role: "iterating", pulls: [10] });
	});

	test("the role a session recorded wins over its branch and its parent's, and only a review's pin over it", () => {
		const on = (name: string, extra: Partial<Session> = {}) =>
			session(name, { branches: [{ name: "quest/m0/a", first: at("10:00:00"), last: at("10:10:00") }], ...extra });
		// Writers that ran `/quest-review` on their own PR, and the reviewer seat one started.
		const writer = on("writer", { start: at("10:00:00") });
		const fixer = on("fixer", { start: at("11:00:00") });
		const seat = on("seat", { harness: "codex" });
		const reviewer = on("reviewer", { start: at("11:00:00") });
		const planner = on("planner");
		const coordinator = session("coordinator");
		const child = session("child", { parent: "coordinator" });
		const helper = session("helper", { parent: "planner" });
		const sessions = [writer, fixer, seat, reviewer, planner, coordinator, child, helper];
		const pr = pull(20, "quest/m0/a", "10:30:00");
		const recorded: Record<string, Role> = {
			writer: "implementing",
			fixer: "iterating",
			seat: "implementing",
			reviewer: "reviewing",
			planner: "planning",
			coordinator: "coordinating",
		};
		const records = buildRecords({
			repository: "acme/proj",
			sessions,
			own: new Map([writer, fixer, seat, reviewer].map((s) => [s, pr])),
			pins: new Map([
				["codex\0seat", { pull: pr.url, branch: "quest/m0/a", role: "reviewing" as const, origin: "acme/proj" }],
			]),
			waits: [],
			emit: new Set(sessions),
			since: 0,
			role: (s) => recorded[s.id!] ?? null,
		});
		expect(Object.fromEntries([...records].map(([s, r]) => [s.id, r.role]))).toEqual({
			writer: "implementing",
			fixer: "iterating",
			seat: "reviewing",
			reviewer: "reviewing",
			planner: "planning",
			// Recorded before it spawned anything on a PR.
			coordinator: "coordinating",
			// A coordinator hands out whole PRs, so its children take none of its role.
			child: "interactive",
			helper: "planning",
		});
	});

	test("with no recorded role, only descendants on PRs make a coordinator, and never one on its own branch", () => {
		const branch = (name: string) => [{ name, first: at("10:00:00"), last: at("10:10:00") }];
		const spawner = session("spawner");
		const idle = session("idle", { parent: "spawner" });
		const lead = session("lead");
		const worker = session("worker", { parent: "lead" });
		const wip = session("wip", { branches: branch("quest/m0/wip") });
		const spike = session("spike", { parent: "wip" });
		const sessions = [spawner, idle, lead, worker, wip, spike];
		const records = buildRecords({
			repository: "acme/proj",
			sessions,
			own: new Map([worker, spike].map((s) => [s, pull(20, "quest/m0/x", "10:30:00")])),
			waits: [],
			emit: new Set(sessions),
			since: 0,
		});
		expect(Object.fromEntries([...records].map(([s, r]) => [s.id, r.role]))).toEqual({
			spawner: "interactive",
			idle: "interactive",
			lead: "coordinating",
			worker: "implementing",
			wip: "implementing",
			spike: "implementing",
		});
	});
});
