import { describe, expect, test, vi } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BreakageRecord, parseBreakage } from "@kixel-ai/quest-core/breakage";
import { parseRecord, parseUpload, type Role, type SessionRecord, type SessionWait } from "@kixel-ai/quest-core/record";
import { type LoggedWait, logWait, pullWaitKind, readWaits, waitsDirectory } from "../src/pr/waits";
import { buildRecords } from "../src/telemetry/records";
import type { Session } from "../src/telemetry/sessions";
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
				waits: [{ kind: "pull", start: "2026-11-06T10:20:00.000Z", end: "2026-11-06T10:10:00.000Z", until: null }],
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
	/** The records of `sessions`, each in the repositories token-max resolved for it. */
	const build = (sessions: Session[], extra: Partial<Parameters<typeof buildRecords>[0]> = {}) =>
		buildRecords({
			repository: "acme/proj",
			sessions,
			emit: new Set(sessions),
			known: (s) => s.repositories,
			waits: [],
			since: 0,
			...extra,
		});
	const branch = (name: string, first = "10:00:00", last = "10:10:00") => ({ name, first: at(first), last: at(last) });
	const sent = (
		name: string,
		first: string,
		last: string,
		headRepository = "acme/proj",
		pull: number | null = null,
	) => ({
		name,
		first: `2026-11-06T${first}.000Z`,
		last: `2026-11-06T${last}.000Z`,
		headRepository,
		pull,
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
		const writer = session("writer", { branches: [branch("quest/m0/a")] });
		const helper = session("helper", { parent: "writer" });
		const planner = session("planner", { branches: [branch("quest-plan/x")] });
		const records = build([ops, writer, helper, planner]);
		// The server guesses each again as PRs open, so none is explicit.
		const guess = { pulls: [], roleExplicit: false };
		expect(parseRecord(records.get(ops))).toMatchObject({ role: "interactive", reachedBranches: [], ...guess });
		expect(parseRecord(records.get(writer))).toMatchObject({ role: "implementing", quest: "quest/m0/a.md", ...guess });
		expect(records.get(helper)).toMatchObject({ role: "implementing", branch: null, ...guess });
		expect(records.get(planner)).toMatchObject({ role: "planning", branch: "quest-plan/x", quest: null, ...guess });
	});

	test("a wait goes to the one sub-agent running where it ran, else stays with its parent", () => {
		const coordinator = session("run");
		const a = session("a", { parent: "run", cwd: "/w/.worktrees/a", start: at("10:10:00"), end: at("10:50:00") });
		const b = session("b", { parent: "run", cwd: "/w/.worktrees/b", start: at("10:20:00"), end: at("11:00:00") });
		const records = build([coordinator, a, b], {
			waits: [
				logged("gate-run", "10:40:00", ["run"], "/w/.worktrees/a/src"),
				logged("gate-queue", "10:25:00", ["run"], "/w"),
				logged("pull", "10:30:00", ["run"], "/w/.worktrees"),
				// Outside any session's window that is running there, it stays with the coordinator.
				logged("gate-run", "11:30:00", ["run"], "/w/.worktrees/b"),
			],
		});
		const of = (s: Session) => records.get(s)!;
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
		const records = build(sessions, { waits: readWaits(0, env) });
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

	test("a Codex session sends the branches its kept start noted after it started, and the one it started on last", () => {
		// Its rollout names only the branch it started on; Quest's stop hook and `quest start` noted the rest.
		const writer = session("w", { harness: "codex", branches: [branch("t3code/x", "10:00:00", "10:00:00")] });
		const started = () => ({
			origin: "acme/proj",
			repositories: ["acme/proj"],
			branch: "t3code/x",
			branches: [branch("t3code/x", "10:00:00", "10:05:00"), branch("quest/m0/a", "10:10:00", "10:50:00")],
		});
		expect(build([writer], { started }).get(writer)).toMatchObject({
			role: "implementing",
			branch: "quest/m0/a",
			reachedBranches: [sent("quest/m0/a", "10:10:00", "10:50:00"), sent("t3code/x", "10:00:00", "10:05:00")],
		});
		expect(build([writer]).get(writer)).toMatchObject({
			branch: "t3code/x",
			reachedBranches: [sent("t3code/x", "10:00:00", "10:00:00")],
		});
	});

	test("the branch a session started on is sent once, from its start, however late it was noted", () => {
		const s = session("s", { branches: [branch("fix", "10:20:00", "10:30:00")] });
		const started = (pull?: string) => () => ({
			origin: "acme/proj",
			repositories: ["acme/proj"],
			branch: "fix",
			branches: [{ ...branch("fix", "10:25:00", "10:40:00"), ...(pull && { pull }) }],
		});
		const reached = (pull?: string) => build([s], { started: started(pull) }).get(s)!.reachedBranches;
		expect(reached()).toEqual([sent("fix", "10:00:00", "10:40:00")]);
		expect(reached("https://github.com/acme/proj/pull/4")).toEqual([
			sent("fix", "10:00:00", "10:40:00", "acme/proj", 4),
		]);
		// Taken with another repository's PR, it names none here either as the branch it started on.
		expect(reached("https://github.com/other/proj/pull/4")).toEqual([]);
	});

	test("a branch is sent once per repository at the same instants, and none where the repository is unknown", () => {
		const both = session("both", { branches: [branch("fix")], repositories: ["acme/proj", "me/proj"] });
		const unknown = session("unknown", { branches: [branch("fix")], repositories: null });
		const records = build([both, unknown]);
		expect(records.get(both)!.reachedBranches).toEqual([
			sent("fix", "10:00:00", "10:10:00"),
			sent("fix", "10:00:00", "10:10:00", "me/proj"),
		]);
		expect(records.get(unknown)).toMatchObject({ branch: "fix", reachedBranches: [] });
	});

	test("a branch taken with its PR names it once, and is left out when the PR is another repository's", () => {
		const s = session("s", { repositories: ["acme/proj", "me/proj"] });
		const taken = (pull: string) => () => ({
			origin: "acme/proj",
			repositories: ["acme/proj", "me/proj"],
			branch: null,
			branches: [{ ...branch("patch-1"), pull }],
		});
		const reached = (pull: string) => build([s], { started: taken(pull) }).get(s)!.reachedBranches;
		expect(reached("https://github.com/acme/proj/pull/40")).toEqual([
			sent("patch-1", "10:00:00", "10:10:00", "acme/proj", 40),
		]);
		for (const other of ["https://github.com/other/proj/pull/40", "https://github.com/acme/proj/pull/40/files"])
			expect(reached(other)).toEqual([]);
	});

	test("a review names the PR it recorded on, or first the branch it reviewed where its checkout pushes", () => {
		const branches = [branch("fix", "10:00:00", "12:30:00"), branch("kix-review/1")];
		const pin = { branch: "fix", role: "reviewing" as const, pushed: "me/proj" };
		const [on, elsewhere, none] = ["on", "elsewhere", "none"].map((name) => session(name, { branches }));
		const child = session("child", { parent: "on", cwd: "/elsewhere" });
		const records = build([on!, elsewhere!, none!, child], {
			pins: new Map([
				["claude\0on", { ...pin, pull: "https://github.com/Acme/proj/pull/7" }],
				["claude\0elsewhere", { ...pin, pull: "https://github.com/other/proj/pull/7" }],
				["claude\0none", { ...pin, pull: null }],
			]),
		});
		const explicit = { branch: "fix", role: "reviewing", roleExplicit: true };
		expect(records.get(on!)).toMatchObject({ ...explicit, pulls: [7] });
		expect(records.get(elsewhere!)).toMatchObject({ ...explicit, pulls: [] });
		// Left last, so the server tries it first, and never on a same-named branch of the repository it fetched from.
		expect(records.get(none!)).toMatchObject({
			...explicit,
			pulls: [],
			reachedBranches: [sent("fix", "10:00:00", "12:30:00", "me/proj"), sent("kix-review/1", "10:00:00", "10:10:00")],
		});
		// The server gives it its parent's PR.
		expect(records.get(child)).toMatchObject({ pulls: [], role: "reviewing", roleExplicit: false });
	});

	test("reviewers, and the innermost of several sessions a wait names", () => {
		const outer = session("m", { start: at("08:00:00"), branches: [branch("quest/m0/c")] });
		const reviewer = session("r", { harness: "codex", start: at("10:30:00"), review: true });
		const remote = session("far", { host: "box", review: true });
		const records = build([outer, reviewer, remote], {
			waits: [
				{
					...logged("gate-run", "10:40:00", []),
					sessions: [
						{ harness: "claude", session: "m" },
						{ harness: "codex", session: "r" },
					],
				},
			],
		});
		expect(records.get(outer)).toMatchObject({ role: "implementing", roleExplicit: false, waits: [] });
		expect(records.get(remote)).toMatchObject({ role: "reviewing", roleExplicit: true, waits: null });
		expect(records.get(reviewer)).toMatchObject({ role: "reviewing", roleExplicit: true });
		expect(records.get(reviewer)!.waits!.map((w) => w.kind)).toEqual(["gate-run"]);
		for (const r of records.values()) expect(parseRecord(JSON.parse(JSON.stringify(r)))).toEqual(r);
	});

	test("a wait begun before the window still counts, and a session with no ID gets a record", () => {
		const anonymous = { ...session("x"), id: null };
		// Its first request in the window comes after the wait ended.
		const named = session("n", { start: at("10:45:00") });
		const records = build([anonymous, named], {
			// Begun at 10:10, before the window opened at 10:20 and before the session's first request in it.
			waits: [{ ...logged("pull", "10:10:00", ["n"]), end: "2026-11-06T10:40:00.000Z" }],
			since: at("10:20:00"),
		});
		expect(records.get(anonymous)).toMatchObject({ session: null });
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
		const records = build([main, sub, remote], {
			waits: [gate("10:20:00", "10:21:00", "10:30:00", 1500), gate("10:40:00", null, "10:41:00", null)],
			since: at("10:00:00"),
		});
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

	test("a pin without a role leaves it guessed from the branch it names", () => {
		const plan = session("plan", { harness: "agy" });
		const impl = session("impl", { harness: "agy" });
		const pin = (name: string) => ({ pull: null, branch: name, pushed: "acme/proj" });
		const records = build([plan, impl], {
			pins: new Map([
				["agy\0plan", pin("quest-import/issue-1")],
				["agy\0impl", pin("quest/m1/audit")],
			]),
		});
		expect(records.get(plan)).toMatchObject({ role: "planning", roleExplicit: false, branch: "quest-import/issue-1" });
		expect(records.get(impl)).toMatchObject({ role: "implementing", roleExplicit: false, quest: "quest/m1/audit.md" });
	});

	test("the role a session recorded wins over its branch and its parent's, and only a review's pin over it", () => {
		const on = (name: string, extra: Partial<Session> = {}) =>
			session(name, { branches: [branch("quest/m0/a")], ...extra });
		// Writers that ran `/quest-review` on their own PR, and the reviewer seat one started.
		const seat = on("seat", { harness: "codex" });
		const coordinator = session("coordinator");
		const child = session("child", { parent: "coordinator" });
		const helper = session("helper", { parent: "planner" });
		const sessions = [on("fixer"), seat, on("reviewer"), on("planner"), on("plain"), coordinator, child, helper];
		const recorded: Record<string, Role> = {
			fixer: "iterating",
			seat: "implementing",
			reviewer: "reviewing",
			planner: "planning",
			coordinator: "coordinating",
		};
		const records = build(sessions, {
			pins: new Map([
				["codex\0seat", { pull: null, branch: "quest/m0/a", role: "reviewing" as const, pushed: "acme/proj" }],
			]),
			role: (s) => recorded[s.id!] ?? null,
		});
		expect(Object.fromEntries([...records].map(([s, r]) => [s.id, [r.role, r.roleExplicit]]))).toEqual({
			fixer: ["iterating", true],
			seat: ["reviewing", true],
			reviewer: ["reviewing", true],
			planner: ["planning", true],
			plain: ["implementing", false],
			coordinator: ["coordinating", true],
			// A coordinator hands out whole PRs, so its children take none of its role.
			child: ["interactive", false],
			helper: ["planning", false],
		});
	});
});
