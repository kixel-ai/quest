import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { type DecisionRecord, type Role, type SessionRecord, parseDecisions } from "../packages/core/src/core";
import {
	type BodyVersion,
	agentEntries,
	askedDecisions,
	decisionRows,
	firstSent,
	sessionAnswers,
	type DecidingSession,
	type DecisionRead,
	type SessionDecisions,
	readDecisions,
	surfacingRows,
	wilson,
} from "../packages/cli/src/decisions";
import type { Pull, Session } from "../packages/cli/src/usage";
import { tempDir } from "./fixture";

const lines = (...records: object[]) => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const skillTurn = (timestamp: string, skill: string) => ({
	type: "user",
	isMeta: true,
	timestamp,
	cwd: "/w",
	message: {
		role: "user",
		content: [{ type: "text", text: `Base directory for this skill: /s/${skill}\n\n# Body` }],
	},
});

/** Claude Code's `AskUserQuestion` call and, `waited` ms later, its answer to each question. */
function asked(id: string, at: string, waited: number, questions: object[], answers: Record<string, string>) {
	const answeredAt = new Date(Date.parse(at) + waited).toISOString();
	return [
		{
			type: "assistant",
			timestamp: at,
			message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions } }] },
		},
		{
			type: "user",
			timestamp: answeredAt,
			cwd: "/w",
			message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "answered" }] },
			toolUseResult: { questions, answers },
		},
	];
}

const question = (text: string, header: string, labels: string[], multiSelect = false) => ({
	question: text,
	header,
	multiSelect,
	options: labels.map((label) => ({ label })),
});

function session(files: string[], extra: Partial<Session> = {}): Session {
	return {
		host: null,
		harness: "claude",
		id: "s1",
		parent: null,
		review: false,
		cwd: "/w",
		repositories: ["acme/proj"],
		branches: [],
		start: 0,
		end: 0,
		models: [
			{
				model: "haiku",
				effort: "low",
				input: 1,
				cacheWrite: 0,
				cacheRead: 0,
				output: 1,
				cost: 0,
				complete: true,
			},
			{
				model: "claude-opus-5-5",
				effort: "high",
				input: 1,
				cacheWrite: 0,
				cacheRead: 0,
				output: 9,
				cost: 1,
				complete: true,
			},
		],
		cost: 1,
		complete: true,
		skippedLines: 0,
		files,
		...extra,
	};
}

// Only the fields `askedDecisions` reads.
/** A session's record, routed in writer A/B `arm` when it names one. */
const record = (role: Role, pulls: number[], arm: "A" | "B" | null = null, rulesVersion = "v1") =>
	({
		role,
		pulls,
		rulesVersion,
		routing: arm === null ? null : { arm, cohort: "advisor-2026-11" },
	}) as SessionRecord;

const pull = (number: number, body: string): Pull => ({
	number,
	url: `https://github.com/acme/proj/pull/${number}`,
	title: "A",
	branch: "quest/m0/a",
	repository: "acme/proj",
	state: "open",
	draft: true,
	created: 0,
	closed: null,
	body,
});

const BODY = [
	"## Waiting",
	"",
	"- Maintainer: which store?",
	"  - D1 (Recommended)",
	"  - R2",
	"- Maintainer (action): sign in",
	"",
	"## Models",
	"",
	"- Size: M",
].join("\n");

function transcript(...records: object[]): string {
	const path = join(tempDir(), "s1.jsonl");
	writeFileSync(path, lines(...records));
	return path;
}

/** Session `s1`'s decisions from `files`, on PR #7 with `BODY`, its answers read as the sender reads them. */
function build(
	files: string[],
	role: Role = "implementing",
	extra: Partial<Session> = {},
	{ rulesVersion, ...more }: Partial<Parameters<typeof askedDecisions>[0]> & { rulesVersion?: string } = {},
): DecisionRecord[] {
	const s = session(files, extra);
	const answers = sessionAnswers(s, "acme/proj");
	return answers === null
		? []
		: askedDecisions({
				repository: "acme/proj",
				session: s,
				record: record(role, [7], "A", rulesVersion),
				answers,
				pulls: [pull(7, BODY)],
				history: new Map(),
				known: ["acme/proj"],
				...more,
			});
}

const read = (files: string[], role: Role = "implementing", extra: Partial<Session> = {}) => build(files, role, extra);

describe("askedDecisions", () => {
	test("records each answer with its recommendation, pick, wait, load, and the writer's arm", () => {
		const path = transcript(
			skillTurn("2026-11-06T09:00:00Z", "quest-start"),
			...asked(
				"q1",
				"2026-11-06T09:01:00Z",
				90_000,
				[
					question("Which store keeps the log?\nMore context.", "Store", ["R2 (Recommended)", "D1"]),
					question("Which wire shape?", "Wire", ["JSON (Recommended)", "CBOR"]),
				],
				{ "Which store keeps the log?\nMore context.": "R2 (Recommended)", "Which wire shape?": "protobuf" },
			),
			skillTurn("2026-11-06T09:05:00Z", "quest-merge"),
			...asked(
				"q2",
				"2026-11-06T09:06:00Z",
				5_000,
				[question("Pick #7?", "Pick", ["/quest-merge (Recommended)", "/quest-advice", "Skip"])],
				{ "Pick #7?": "/quest-advice" },
			),
		);
		const found = read([path]);
		expect(parseDecisions({ decisions: found }).decisions).toEqual(found);
		const actor = {
			role: "implementing",
			harness: "claude",
			model: "claude-opus-5-5",
			effort: "high",
			arm: "A",
			cohort: "advisor-2026-11",
		};
		const base = { repository: "acme/proj", number: 7, session: "s1", surfaced: true };
		expect(found).toEqual([
			{
				...base,
				index: 1,
				at: "2026-11-06T09:02:30.000Z",
				title: "scope question",
				actor,
				category: "scope",
				recommended: null,
				picked: null,
				answer: "agreed",
				load: { prompts: 1, waiting: 2, answerMs: 90_000 },
				rulesVersion: "v1",
			},
			{
				...base,
				index: 2,
				at: "2026-11-06T09:02:30.000Z",
				title: "public-api question",
				actor,
				category: "public-api",
				recommended: null,
				picked: null,
				answer: "override",
				load: { prompts: 2, waiting: 2, answerMs: 90_000 },
				rulesVersion: "v1",
			},
			{
				...base,
				index: 3,
				at: "2026-11-06T09:06:05.000Z",
				title: "merge-pick question",
				actor,
				category: "merge-pick",
				recommended: null,
				picked: null,
				answer: "other-option",
				load: { prompts: 3, waiting: 2, answerMs: 5_000 },
				rulesVersion: "v1",
			},
		]);
	});

	test("a reviewer on the same PR and model takes no writer arm", () => {
		const path = transcript(...asked("q", "2026-11-06T09:01:00Z", 1, [question("Q?", "H", ["A"])], { "Q?": "A" }));
		expect(read([path], "reviewing")[0]!.actor).toMatchObject({ role: "reviewing", arm: null, cohort: null });
	});

	test("splits a multi-select's joined picks, and leaves no answer without a recommendation or for an explanation", () => {
		const path = transcript(
			skillTurn("2026-11-06T09:00:00Z", "quest-plan"),
			...asked(
				"q",
				"2026-11-06T09:01:00Z",
				1_000,
				[
					question("Which hosts?", "Hosts", ["linux (Recommended)", "macos (Recommended)", "windows"], true),
					question("Keep the follow-up?", "Keep", ["Keep (Recommended)", "Drop", "Explain it first"]),
					question("Which name?", "Name", ["a", "b"]),
				],
				{ "Which hosts?": "linux, macos", "Keep the follow-up?": "Explain it first", "Which name?": "b" },
			),
		);
		expect(read([path]).map((d) => [d.category, d.answer])).toEqual([
			["plan", "agreed"],
			["plan", null],
			["plan", null],
		]);
	});

	test("reads nothing from a session on another host, a partly unreadable one, or a deleted transcript", () => {
		const path = transcript(...asked("q", "2026-11-06T09:01:00Z", 1, [question("Q?", "H", ["A"])], { "Q?": "A" }));
		expect(read([path], "implementing", { host: "mini" })).toEqual([]);
		expect(read([path], "implementing", { skippedLines: 1 })).toEqual([]);
		expect(read([join(tempDir(), "gone.jsonl")])).toEqual([]);
	});

	test("a session on several PRs names none, and counts no PR's waiting items", () => {
		const path = transcript(...asked("q", "2026-11-06T09:01:00Z", 1, [question("Q?", "H", ["A"])], { "Q?": "A" }));
		const [found] = build([path], "coordinating", {}, { record: record("coordinating", [7, 8]) });
		expect(found).toMatchObject({ number: null, load: { prompts: 1, waiting: 0, answerMs: 1 } });
	});

	test("names the PR its branch headed at the answer, with that PR's body as it stood then", () => {
		const at = (time: string) => Date.parse(time);
		const path = transcript(
			...asked("q1", "2026-11-06T09:01:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
			...asked("q2", "2026-11-06T10:01:00Z", 1_000, [question("B?", "B", ["y (Recommended)"])], { "B?": "y" }),
			...asked("q3", "2026-11-06T10:05:00Z", 1_000, [question("C?", "C", ["z (Recommended)"])], { "C?": "z" }),
			...asked("q4", "2026-11-06T11:05:00Z", 1_000, [question("D?", "D", ["w (Recommended)"])], { "D?": "w" }),
		);
		const branches = [
			{ name: "quest/m0/a", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T09:30:00Z") },
			{ name: "quest/m0/b", first: at("2026-11-06T10:00:00Z"), last: at("2026-11-06T10:30:00Z") },
			{ name: "scratch", first: at("2026-11-06T11:00:00Z"), last: at("2026-11-06T11:30:00Z") },
		];
		// #7's queue was handed back after the answer and cleared since; #8's body was never edited.
		const history = new Map([
			[
				7,
				[
					{
						at: at("2026-11-06T08:00:00Z"),
						body: "## Models\n\n- Size: M\n",
					},
					{ at: at("2026-11-06T09:30:00Z"), body: BODY },
					{ at: at("2026-11-06T09:40:00Z"), body: "" },
				],
			],
		]);
		const found = build(
			[path],
			"implementing",
			{ branches },
			{
				record: record("implementing", [8], "B"),
				pulls: [pull(7, ""), { ...pull(8, BODY), branch: "quest/m0/b" }],
				history,
			},
		);
		// The writer's arm is its routing's, on every PR it answered on.
		expect(found.map((d) => [d.number, d.load.prompts, d.load.waiting, d.actor.arm])).toEqual([
			[7, 1, 0, "B"],
			[8, 1, 2, "B"],
			[8, 2, 2, "B"],
			// A branch heading no PR names none.
			[null, 1, 0, "B"],
		]);
	});

	test("names the PR of a branch its kept start noted, as a Codex rollout records only its first", () => {
		const at = (time: string) => Date.parse(time);
		const path = transcript(
			...asked("q1", "2026-11-06T10:05:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		);
		const branches = [{ name: "scratch", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T09:00:00Z") }];
		const claimed = { name: "quest/m0/a", first: at("2026-11-06T10:00:00Z"), last: at("2026-11-06T10:30:00Z") };
		const start = { origin: "acme/proj", repositories: ["acme/proj"], branch: "scratch", branches: [claimed] };
		const on = (more: Partial<Parameters<typeof askedDecisions>[0]>) =>
			build([path], "implementing", { branches }, { pulls: [pull(7, BODY)], ...more }).map((d) => d.number);
		expect(on({ start })).toEqual([7]);
		expect(on({})).toEqual([null]);
		// A branch noted only after the answer names none.
		expect(on({ start: { ...start, branches: [{ ...claimed, first: at("2026-11-06T10:10:00Z") }] } })).toEqual([
			null,
		]);
	});

	test("names only a PR headed from the session's own repositories, as session attribution does", () => {
		const at = (time: string) => Date.parse(time);
		const path = transcript(
			...asked("q1", "2026-11-06T10:05:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		);
		const branches = [{ name: "main", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T10:30:00Z") }];
		const own = { ...pull(7, BODY), branch: "main" };
		// Another fork's newer PR from a branch of the same name, opened before the answer.
		const stranger = {
			...pull(9, ""),
			url: "https://github.com/acme/proj/pull/9",
			branch: "main",
			repository: "stranger/proj",
			created: at("2026-11-06T10:00:00Z"),
		};
		const on = (pulls: Pull[], more: Partial<Parameters<typeof askedDecisions>[0]> = {}) =>
			build([path], "implementing", { branches }, { pulls, ...more }).map((d) => d.number);
		expect(on([own, stranger])).toEqual([7]);
		expect(on([stranger])).toEqual([null]);
		// Without the session's repositories, a branch name alone names none.
		expect(on([own], { known: null })).toEqual([null]);
	});

	test("names a PR that merged before the answer if it was open when the session reached its branch", () => {
		const at = (time: string) => Date.parse(time);
		const path = transcript(
			...asked("q1", "2026-11-06T10:05:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		);
		const branches = [{ name: "quest/m0/a", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T10:30:00Z") }];
		const merged = (closed: string): Pull => ({ ...pull(7, BODY), state: "merged", closed: at(closed) });
		const on = (pulls: Pull[]) => build([path], "implementing", { branches }, { pulls }).map((d) => d.number);
		expect(on([merged("2026-11-06T09:30:00Z")])).toEqual([7]);
		// One already closed when the session reached the branch names none.
		expect(on([merged("2026-11-06T08:30:00Z")])).toEqual([null]);
	});

	test("names the replacement once the session reuses a merged PR's branch for a new one", () => {
		const at = (time: string) => Date.parse(time);
		const path = transcript(
			...asked("q1", "2026-11-06T10:05:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		);
		const branches = [{ name: "quest/m0/a", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T10:30:00Z") }];
		const merged: Pull = { ...pull(7, BODY), state: "merged", closed: at("2026-11-06T09:30:00Z") };
		const replacement = (created: string, repository = "acme/proj"): Pull => ({
			...pull(8, BODY),
			url: "https://github.com/acme/proj/pull/8",
			repository,
			created: at(created),
		});
		const on = (pulls: Pull[]) => build([path], "implementing", { branches }, { pulls }).map((d) => d.number);
		// The post-merge follow-up: no replacement yet, so the merged PR keeps the answer.
		expect(on([merged])).toEqual([7]);
		// The reused branch: a replacement opened after the merge and by the answer takes it.
		expect(on([merged, replacement("2026-11-06T09:45:00Z")])).toEqual([8]);
		// One opened only after the answer leaves it on the merged PR.
		expect(on([merged, replacement("2026-11-06T10:10:00Z")])).toEqual([7]);
		// Another fork's PR from a branch of the same name replaces nothing.
		expect(on([merged, replacement("2026-11-06T09:45:00Z", "stranger/proj")])).toEqual([7]);
	});
});

test("a typed acceptance of the recommendation agrees, and an Accept option is a review acceptance", () => {
	const path = transcript(
		skillTurn("2026-11-06T09:00:00Z", "quest-review"),
		...asked(
			"q",
			"2026-11-06T09:01:00Z",
			1_000,
			[
				question("Which store?", "Store", ["R2 (Recommended)", "D1"]),
				question("What now with the open findings?", "Findings", ["Accept (Recommended)", "Fix them"]),
			],
			{ "Which store?": "whatever you recommend", "What now with the open findings?": "Fix them" },
		),
	);
	expect(read([path]).map((d) => [d.category, d.answer])).toEqual([
		["scope", "agreed"],
		["review-accept", "other-option"],
	]);
});

test("an answer that only opens like an acceptance overrides, and a plan's Accept option stays plan", () => {
	const path = transcript(
		skillTurn("2026-11-06T09:00:00Z", "quest-plan"),
		...asked(
			"q",
			"2026-11-06T09:01:00Z",
			1_000,
			[
				question("Which store?", "Store", ["R2 (Recommended)", "D1"]),
				question("Keep this boundary?", "Boundary", ["Accept this boundary (Recommended)", "Widen it"]),
			],
			{
				"Which store?": "Your recommendation misses the retention requirement. Use D1.",
				"Keep this boundary?": "Go with your recommendation!",
			},
		),
	);
	expect(read([path]).map((d) => [d.category, d.answer])).toEqual([
		["plan", "override"],
		["plan", "agreed"],
	]);
});

/** A Codex rollout asking one question at `at`, answered a second later, forked when `forked` says so. */
function codexRollout(at: string, forked: boolean): string {
	const answered = new Date(Date.parse(at) + 1_000).toISOString();
	const path = join(tempDir(), "rollout.jsonl");
	writeFileSync(
		path,
		lines(
			{
				type: "session_meta",
				timestamp: "2026-11-06T10:00:00.000Z",
				payload: {
					id: "s1",
					cwd: "/w",
					source: "vscode",
					originator: "Codex Desktop",
					...(forked && { forked_from_id: "parent" }),
				},
			},
			{
				type: "response_item",
				timestamp: at,
				payload: {
					type: "function_call",
					name: "request_user_input",
					call_id: "c",
					arguments: JSON.stringify({
						questions: [
							{
								id: "q",
								header: "Mode",
								question: "Which mode?",
								options: [{ label: "Safe (Recommended)" }],
							},
						],
					}),
				},
			},
			{
				type: "response_item",
				timestamp: forked ? at : answered,
				payload: {
					type: "function_call_output",
					call_id: "c",
					output: '{"answers":{"q":{"answers":["Safe (Recommended)"]}}}',
				},
			},
		),
	);
	return path;
}

test("a forked Codex rollout leaves out the answers it copied from its parent", () => {
	const codex = { harness: "codex" } as const;
	expect(read([codexRollout("2026-11-06T10:05:00.000Z", false)], "implementing", codex)).toHaveLength(1);
	// The fork copies its parent's history stamped with its own first instant.
	expect(read([codexRollout("2026-11-06T10:00:00.000Z", true)], "implementing", codex)).toEqual([]);
	expect(read([codexRollout("2026-11-06T10:05:00.000Z", true)], "implementing", codex)).toHaveLength(1);
});

test("firstSent keeps each decision's PR, load, arm, and rules as first sent", () => {
	const dir = tempDir();
	const path = transcript(
		...asked("q1", "2026-11-06T09:01:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
	);
	const first = firstSent(read([path]), dir, true);
	expect(first[0]).toMatchObject({ number: 7, load: { prompts: 1, waiting: 2 }, rulesVersion: "v1" });
	// Resent by a newer quest once the PR's queue cleared and its edits no longer reach back, with a new question.
	const later = transcript(
		...asked("q1", "2026-11-06T09:01:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		...asked("q2", "2026-11-06T10:01:00Z", 1_000, [question("B?", "B", ["y (Recommended)"])], { "B?": "y" }),
	);
	const resend = build(
		[later],
		"implementing",
		{},
		{ record: record("implementing", [7], null, "v2"), pulls: [pull(7, "")] },
	);
	// Read without keeping changes nothing on disk.
	expect(firstSent(resend, dir, false)[1]).toMatchObject({ load: { waiting: 0 }, rulesVersion: "v2" });
	const resent = firstSent(resend, dir, true);
	expect(resent.map((d) => [d.number, d.load.prompts, d.load.waiting, d.actor.arm, d.rulesVersion])).toEqual([
		[7, 1, 2, "A", "v1"],
		[7, 2, 0, null, "v2"],
	]);
	expect(firstSent(resend, dir, false)).toEqual(resent);
});

test("no question words or option labels leave the host, only the category and how the answer compared", () => {
	const path = transcript(
		...asked("q", "2026-11-06T09:01:00Z", 1_000, [question("Rotate key sk-1?", "Key", ["Yes (Recommended)"])], {
			"Rotate key sk-1?": "Yes",
		}),
	);
	const [plain] = read([path]);
	expect(plain).toMatchObject({ title: "scope question", recommended: null, picked: null, answer: "agreed" });
	expect(JSON.stringify(plain)).not.toContain("sk-1");
	expect(parseDecisions({ decisions: [plain!] }).decisions).toHaveLength(1);
});

test("wilson gives the 95% score interval, none without trials", () => {
	expect(wilson(0, 0)).toBeNull();
	const { low, high } = wilson(8, 10)!;
	expect(low).toBeCloseTo(0.4902, 4);
	expect(high).toBeCloseTo(0.9433, 4);
	expect(wilson(5, 5)!.high).toBe(1);
	expect(wilson(0, 5)!.low).toBeCloseTo(0, 10);
});

test("decisionRows groups by rules, category, and asker, counting answers, PRs, escapes, and the median wait", () => {
	const decision = (index: number, extra: Partial<DecisionRecord>): DecisionRecord => ({
		repository: "acme/proj",
		number: 7,
		session: "s1",
		index,
		at: "2026-11-06T09:00:00.000Z",
		title: "Q",
		actor: { role: "implementing", harness: "claude", model: "m", effort: "high", arm: null, cohort: null },
		category: "scope",
		surfaced: true,
		recommended: "a",
		picked: "a",
		answer: "agreed",
		load: { prompts: index, waiting: 0, answerMs: 1_000 * index },
		rulesVersion: "v1",
		...extra,
	});
	// #7 escaped its first week, and counts once for its two decisions; #8 merged too recently to judge; #10's one
	// decision was answered after it merged, so it judges nothing.
	const merged = Date.parse("2026-11-07T00:00:00Z");
	const made = [
		decision(1, {}),
		decision(2, { answer: "other-option", number: 8 }),
		decision(3, { answer: null, recommended: null, load: { prompts: 3, waiting: 0, answerMs: null } }),
		decision(4, { answer: "override", number: null }),
		decision(5, { category: "merge-pick", number: 9 }),
		decision(6, { rulesVersion: "v2" }),
		decision(7, { rulesVersion: "v3", number: 10, at: "2026-11-08T00:00:00.000Z" }),
		// Made unasked, so it counts toward its row's surfaced share and none of its answers.
		decision(1, {
			surfaced: false,
			recommended: null,
			picked: null,
			answer: null,
			load: { prompts: 0, waiting: 0, answerMs: null },
		}),
	];
	const rows = decisionRows(
		made,
		new Map([
			[7, { merged, escaped: true }],
			[8, { merged, escaped: null }],
			[9, { merged, escaped: false }],
			[10, { merged, escaped: true }],
		]),
	);
	expect(rows.map((r) => [r.rulesVersion, r.category, r.asked, r.unasked, r.pulls, r.answered, r.agreed])).toEqual([
		["v1", "merge-pick", 1, 0, 1, 1, 1],
		["v1", "scope", 4, 1, 2, 3, 1],
		["v2", "scope", 1, 0, 1, 1, 1],
		["v3", "scope", 1, 0, 1, 1, 1],
	]);
	// Across categories, the v1 seat asked 5 of the 6 decisions it made.
	expect(surfacingRows(made).map((r) => [r.rulesVersion, r.asked, r.unasked, r.surfaced])).toEqual([
		["v1", 5, 1, wilson(5, 6)],
		["v2", 1, 0, wilson(1, 1)],
		["v3", 1, 0, wilson(1, 1)],
	]);
	expect(rows[1]).toMatchObject({ otherOption: 1, override: 1, medianAnswerMs: 2_000 });
	expect(rows[1]!.agreement).toEqual(wilson(1, 3));
	expect(rows.map((r) => [r.judged, r.escaped])).toEqual([
		[1, 0],
		[1, 1],
		[1, 1],
		[0, 0],
	]);
	expect(rows[1]!.escape).toEqual(wilson(1, 1));
	expect(rows[3]!.escape).toBeNull();
});

describe("readDecisions", () => {
	const at = (minute: number) => Date.parse("2026-11-06T10:00:00Z") + minute * 60_000;
	/** A local session `id` on #7's branch from `from` to `to`, in minutes past 10:00. */
	const on = (id: string, from: number, to: number, extra: Partial<Session> = {}) =>
		session([], {
			id,
			branches: [{ name: "quest/m0/a", first: at(from), last: at(to) }],
			start: at(from),
			end: at(to),
			...extra,
		});
	const deciding = (s: Session, role: Role = "implementing", pulls = [7]): DecidingSession => ({
		session: s,
		record: record(role, pulls, "B"),
		answers: [],
		start: null,
		known: ["acme/proj"],
	});
	const bystander = (s: Session) => ({ session: s, start: null, known: ["acme/proj"] });
	/** The sessions `quest review` or `quest advise` started, as their kept seats name them. */
	const SEATED = new Set(["s3", "s5"]);
	const decisions = (body: string) => `Intro.\n\n## Decisions\n\n${body}\n## Models\n\n- Size: M\n`;
	/** Decisions read with `history`, recording the PRs whose history was asked for. */
	const sources = (more: Partial<DecisionRead> & { versions?: Map<number, BodyVersion[]> }) => {
		const asked: number[][] = [];
		const { versions = new Map(), ...rest } = more;
		return {
			asked,
			read: readDecisions({
				repository: "acme/proj",
				sessions: [],
				bystanders: [],
				pulls: [pull(7, "")],
				history: async (numbers) => {
					asked.push(numbers);
					return versions;
				},
				seated: (s) => SEATED.has(s.id!),
				...rest,
			}),
		};
	};
	const read = (sessions: Session[], versions: [number, string][], bystanders: Session[] = []) =>
		sources({
			sessions: sessions.map((s) => deciding(s)),
			bystanders: bystanders.map((s) => bystander(s)),
			versions: new Map([[7, versions.map(([minute, body]) => ({ at: at(minute), body }))]]),
		}).read;
	const entries = (found: SessionDecisions) =>
		found.decisions.map((list) => list.map((d) => [d.session, d.index, d.at, d.load.waiting]));

	test("reads each Agent: entry under ## Decisions, joining wrapped lines, whatever the line endings", () => {
		const body = [
			"## Decisions",
			"",
			"- Agent: kept the",
			"  old  flag",
			"  - nested detail",
			"- Maintainer: picked D1",
			"* Agent: one more",
			"",
			"## Waiting",
			"",
			"- Agent: not a decision",
		];
		expect(agentEntries(body.join("\n"))).toEqual(["kept the old flag", "one more"]);
		expect(agentEntries(body.join("\r\n"))).toEqual(["kept the old flag", "one more"]);
		expect(agentEntries("- Agent: no section\n")).toEqual([]);
	});

	test("an entry counts once, for the session that introduced it, however many later sessions carry it", async () => {
		const writer = on("s1", 0, 10);
		const iterator = on("s2", 20, 30);
		const found = await read(
			[writer, iterator],
			[
				[0, "Opened."],
				[5, decisions("- Agent: a\n- Agent: b\n")],
				// The iterator rewrites the body, carrying both, adds one, and later drops b, which still counts.
				[
					25,
					`Rewritten.\n\n${decisions("- Agent: a\n- Agent: b\n- Agent: c\n")}\n## Waiting\n\n- Maintainer: ok?\n`,
				],
				[26, decisions("- Agent: a\n- Agent: c\n")],
				// Restoring b adds nothing, since an edit already held it, and an entry pasted twice counts once.
				[27, decisions("- Agent: a\n- Agent: b\n- Agent: c\n")],
				[28, decisions("- Agent: a\n- Agent: b\n- Agent: c\n- Agent: d\n- Agent: d\n")],
			],
		);
		expect(entries(found)).toEqual([
			[
				["s1", 1, new Date(at(5)).toISOString(), 0],
				["s1", 2, new Date(at(5)).toISOString(), 0],
			],
			[
				["s2", 1, new Date(at(25)).toISOString(), 1],
				["s2", 2, new Date(at(28)).toISOString(), 0],
			],
		]);
		expect(found.unclaimed).toEqual([]);
		const [entry] = found.decisions[1]!;
		expect(entry).toMatchObject({
			number: 7,
			category: "local-choice",
			surfaced: false,
			title: "local-choice entry",
			answer: null,
			actor: {
				role: "implementing",
				model: "claude-opus-5-5",
				effort: "high",
				arm: "B",
				cohort: "advisor-2026-11",
			},
			load: { prompts: 0, answerMs: null },
			rulesVersion: "v1",
		});
		// The entries' words never leave the host, and the store's own parser takes them beside asked decisions.
		expect(JSON.stringify(found.decisions)).not.toContain("Agent");
		expect(parseDecisions({ decisions: found.decisions.flat() }).decisions).toHaveLength(4);
	});

	test("a reworded entry, a shared branch, or an entry older than the edits read claims nothing, and says so", async () => {
		const writer = on("s1", 0, 10);
		const reworded = await read(
			[writer],
			[
				[1, decisions("- Agent: a\n")],
				[2, decisions("- Agent: a, reworded\n")],
			],
		);
		expect(entries(reworded)).toEqual([[["s1", 1, new Date(at(1)).toISOString(), 0]]]);
		expect(reworded.unclaimed).toEqual([
			{ number: 7, at: new Date(at(2)).toISOString(), entries: 1, reason: "reworded" },
		]);
		// Another session of this host on the branch at the edit, even one not being sent.
		const shared = await read([writer], [[5, decisions("- Agent: a\n")]], [on("s2", 4, 6)]);
		expect(entries(shared)).toEqual([[]]);
		expect(shared.unclaimed.map((u) => u.reason)).toEqual(["sessions"]);
		// Within the clock skew of one session's run but not the other's.
		expect(entries(await read([writer], [[11, decisions("- Agent: a\n")]], [on("s2", 13, 14)]))).toEqual([
			[["s1", 1, new Date(at(11)).toISOString(), 0]],
		]);
		const truncated = await read(
			[writer],
			Array.from({ length: 100 }, (_, i) => [5, decisions(i < 99 ? "- Agent: a\n" : "- Agent: a\n- Agent: b\n")]),
		);
		expect(entries(truncated)).toEqual([[["s1", 1, new Date(at(5)).toISOString(), 0]]]);
		expect(truncated.unclaimed.map((u) => [u.reason, u.entries])).toEqual([["truncated", 1]]);
		// An edit no session here was on, as a person's, is not this host's to report.
		expect(await read([writer], [[40, decisions("- Agent: a\n")]])).toEqual({ decisions: [[]], unclaimed: [] });
	});

	test("a session begun after the edit, or one that only reads the PR, never competes for it", async () => {
		const writer = on("s1", 0, 10);
		// `quest review`'s seats start in the same checkout moments after the writer's edit, or run through it, whether
		// sent with the writer or in an earlier pass, whatever role their records were inferred.
		const found = await sources({
			sessions: [deciding(writer), deciding(on("s3", 1, 9), "iterating")],
			bystanders: [
				bystander(on("s2", 5.25, 9)),
				bystander(on("s4", 1, 9, { review: true })),
				bystander(on("s5", 1, 9)),
			],
			versions: new Map([[7, [{ at: at(5), body: decisions("- Agent: a\n") }]]]),
		}).read;
		expect(found.decisions.map((list) => list.map((d) => d.session))).toEqual([["s1"], []]);
		expect(found.unclaimed).toEqual([]);
	});

	test("a review seat's sub-agent never competes with the writer", async () => {
		const writer = on("s1", 0, 10);
		const child = on("s9", 4, 6, { parent: "s3" });
		expect(entries(await read([writer, child], [[5, decisions("- Agent: a\n")]], [on("s3", 1, 9)]))).toEqual([
			[["s1", 1, new Date(at(5)).toISOString(), 0]],
			[],
		]);
	});

	test("a sub-agent on the branch with its parent leaves the entry to the parent", async () => {
		const parent = on("s1", 0, 10);
		const child = on("s9", 4, 6, { parent: "s1" });
		expect(entries(await read([parent, child], [[5, decisions("- Agent: a\n")]]))).toEqual([
			[["s1", 1, new Date(at(5)).toISOString(), 0]],
			[],
		]);
	});

	test("reads every PR a writer's branches headed, and an Antigravity writer's pinned PR, but none for a reader", async () => {
		// The writer reached #8's branch after #7's, so its record names only #7.
		const writer = session([], {
			id: "s1",
			branches: [
				{ name: "quest/m0/a", first: at(0), last: at(4) },
				{ name: "quest/m0/b", first: at(5), last: at(10) },
			],
			start: at(0),
			end: at(10),
		});
		const second = { ...pull(8, ""), branch: "quest/m0/b" };
		const { read: found, asked } = sources({
			sessions: [deciding(writer)],
			pulls: [pull(7, ""), second],
			versions: new Map([[8, [{ at: at(6), body: decisions("- Agent: a\n") }]]]),
		});
		expect((await found).decisions[0]!.map((d) => d.number)).toEqual([8]);
		expect(asked).toEqual([[7, 8]]);
		const agy = session([], { id: "g1", harness: "agy", start: at(0), end: at(10) });
		const pinned = sources({
			sessions: [deciding(agy, "implementing", [8])],
			pulls: [pull(7, ""), second],
			versions: new Map([[8, [{ at: at(6), body: decisions("- Agent: a\n") }]]]),
		});
		expect((await pinned.read).decisions[0]!.map((d) => [d.actor.harness, d.number])).toEqual([["agy", 8]]);
		const reader = sources({ sessions: [deciding(on("s3", 0, 10))] });
		// A `/quest-review` session, whose record says reviewing, still writes the body.
		const reviewing = sources({
			sessions: [deciding(on("s6", 0, 10), "reviewing")],
			versions: new Map([[7, [{ at: at(5), body: decisions("- Agent: a\n") }]]]),
		});
		expect((await reviewing.read).decisions[0]!.map((d) => d.actor.role)).toEqual(["reviewing"]);
		expect(await reader.read).toEqual({ decisions: [[]], unclaimed: [] });
		expect(reader.asked).toEqual([]);
	});

	test("an entry numbers apart from asked decisions, counting the prompts on its PR before it", async () => {
		const dir = tempDir();
		const path = transcript(
			...asked("q1", "2026-11-06T10:03:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		);
		const s = on("s1", 0, 10, { files: [path] });
		const read = async (created: number, history: BodyVersion[]) =>
			(
				await sources({
					sessions: [{ ...deciding(s), answers: sessionAnswers(s, "acme/proj")! }],
					pulls: [{ ...pull(7, decisions("- Agent: a\n")), created: at(created) }],
					versions: new Map([[7, history]]),
				}).read
			).decisions[0]!;
		const found = await read(2, [
			{ at: at(2), body: "Opened." },
			{ at: at(5), body: decisions("- Agent: a\n") },
		]);
		expect(found.map((d) => [d.surfaced, d.index, d.load.prompts])).toEqual([
			[true, 1, 1],
			[false, 1, 1],
		]);
		// A PR never edited holds its entries from when it opened.
		expect((await read(4, [])).at(-1)).toMatchObject({ surfaced: false, at: new Date(at(4)).toISOString() });
		// The first-sent cache keeps each apart, so sending the asked one first leaves the unasked one to keep.
		firstSent([found[0]!], dir, true);
		const later = found.map((d) => ({ ...d, load: { ...d.load, waiting: 5 } }));
		expect(firstSent(later, dir, true).map((d) => d.load.waiting)).toEqual([0, 5]);
	});
});
