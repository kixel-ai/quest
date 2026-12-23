import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	firstSent,
	projectedAnswers,
	sessionAnswers,
	sessionDecisions,
	sessionPosts,
} from "../packages/cli/src/telemetry/decisions";
import type { Pull, Session } from "../packages/cli/src/telemetry/sessions";

import { afkUnsure, type DecisionRecord, parseDecisions, type Role, type SessionRecord } from "../packages/core/src";
import { configure, initRepository, tempDir } from "./fixture";
import { dialog, t3State } from "./t3";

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
		deferredBytes: 0,
		files,
		...extra,
	};
}

// Only the fields `sessionDecisions` reads.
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
	branch: "quest/m0/a",
	repository: "acme/proj",
	state: "open",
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
	{ rulesVersion, ...more }: Partial<Parameters<typeof sessionDecisions>[0]> & { rulesVersion?: string } = {},
): DecisionRecord[] {
	const s = session(files, extra);
	const answers = sessionAnswers(s, "acme/proj");
	return answers === null
		? []
		: sessionDecisions({
				repository: "acme/proj",
				session: s,
				record: record(role, [7], "A", rulesVersion),
				answers,
				posts: sessionPosts(s, "acme/proj")!,
				pulls: [pull(7, BODY)],
				history: new Map(),
				known: ["acme/proj"],
				...more,
			});
}

const read = (files: string[], role: Role = "implementing", extra: Partial<Session> = {}) => build(files, role, extra);

describe("sessionDecisions", () => {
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
				dialogId: "q1",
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
				dialogId: "q1",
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
				dialogId: "q2",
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

	test("an ad-hoc answer keeps its interactive actor without a PR", () => {
		const path = transcript(...asked("q", "2026-11-06T09:01:00Z", 1, [question("Q?", "H", ["A"])], { "Q?": "A" }));
		const decisions = build([path], "interactive", {}, { record: record("interactive", []), pulls: [] });
		expect(parseDecisions({ decisions }).decisions).toMatchObject([{ actor: { role: "interactive" }, number: null }]);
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
		const on = (more: Partial<Parameters<typeof sessionDecisions>[0]>) =>
			build([path], "implementing", { branches }, { pulls: [pull(7, BODY)], ...more }).map((d) => d.number);
		expect(on({ start })).toEqual([7]);
		expect(on({})).toEqual([null]);
		// A branch noted only after the answer names none.
		expect(on({ start: { ...start, branches: [{ ...claimed, first: at("2026-11-06T10:10:00Z") }] } })).toEqual([null]);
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
		const on = (pulls: Pull[], more: Partial<Parameters<typeof sessionDecisions>[0]> = {}) =>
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

	test("names the one repository PR a question links, else a coordinator's names none while a writer's reads its branch", () => {
		const at = (time: string) => Date.parse(time);
		const ask = (id: string, minute: number, text: string, header = "H") =>
			asked(id, `2026-11-06T10:0${minute}:00Z`, 1_000, [question(text, header, ["x (Recommended)"])], {
				[text]: "x",
			});
		const path = transcript(
			...ask("q1", 1, "Merge https://github.com/acme/proj/pull/8 now?"),
			...ask("q2", 2, "Which store?"),
			// Two of the repository's PRs, one only in the header.
			...ask("q3", 3, "Land https://github.com/acme/proj/pull/8 first?", "https://github.com/acme/proj/pull/7"),
			// Another repository's PR, and a link to the same PR twice in another case.
			...ask("q4", 4, "Pick https://github.com/other/proj/pull/8?"),
			...ask("q5", 5, "Pick https://github.com/Acme/Proj/pull/8, i.e. https://github.com/acme/proj/pull/8?"),
			// A number the repository has no such PR for.
			...ask("q6", 6, "Pick https://github.com/acme/proj/pull/99?"),
			// Two links, one to a PR not read, which still makes it ambiguous.
			...ask("q7", 7, "Land https://github.com/acme/proj/pull/8 or https://github.com/acme/proj/pull/99?"),
		);
		// The session sits on #7's branch throughout, as a coordinator may while asking about another PR.
		const branches = [{ name: "quest/m0/a", first: at("2026-11-06T09:00:00Z"), last: at("2026-11-06T10:30:00Z") }];
		const pulls = [pull(7, BODY), { ...pull(8, ""), branch: "quest/m0/b" }];
		const on = (role: Role) =>
			build([path], role, { branches }, { record: record(role, [7]), pulls }).map((d) => d.number);
		for (const role of ["coordinating", "merging", "advising", "auditing", "interactive"] as const)
			expect(on(role)).toEqual([8, null, null, null, 8, null, null]);
		for (const role of ["implementing", "planning", "breaking", "iterating", "reviewing"] as const)
			expect(on(role)).toEqual([8, 7, 7, 7, 8, 7, 7]);
	});
});

test("each entry a post introduced is one unasked decision, indexed apart, on the PR its post or branch names", () => {
	const at = (time: string) => Date.parse(time);
	const call = (id: string, timestamp: string, name: string, input: object) => ({
		type: "assistant",
		timestamp,
		message: { content: [{ type: "tool_use", id, name, input }] },
	});
	const path = transcript(
		...asked("q1", "2026-11-06T10:01:00Z", 1_000, [question("A?", "A", ["x (Recommended)"])], { "A?": "x" }),
		// A bare edit posts to the PR its branch heads.
		call("p1", "2026-11-06T10:05:00Z", "Bash", {
			command: "gh pr edit --body-file - <<'EOF'\n## Decisions\n\n- Agent: one\n- Agent: two\nEOF",
		}),
		call("p2", "2026-11-06T10:20:00Z", "mcp__t3-code__pull_request_update", {
			repository: "acme/proj",
			number: 8,
			body: "## Decisions\n\n- Agent: three\n",
		}),
	);
	const branches = [
		{
			name: "quest/m0/a",
			first: at("2026-11-06T10:00:00Z"),
			last: at("2026-11-06T10:30:00Z"),
		},
	];
	// #7's post left two waiting items; the one before it, none.
	const history = new Map([
		[
			7,
			[
				{ at: at("2026-11-06T09:00:00Z"), body: "" },
				{ at: at("2026-11-06T10:05:20Z"), body: BODY },
			],
		],
	]);
	const found = build(
		[path],
		"implementing",
		{ branches },
		{ pulls: [pull(7, ""), { ...pull(8, ""), branch: "quest/m0/b" }], history },
	);
	expect(found.map((d) => [d.surfaced, d.index, d.number, d.at, d.load.prompts, d.load.waiting])).toEqual([
		[true, 1, 7, "2026-11-06T10:01:01.000Z", 1, 0],
		[false, 1, 7, "2026-11-06T10:05:00.000Z", 1, 2],
		[false, 2, 7, "2026-11-06T10:05:00.000Z", 1, 2],
		[false, 3, 8, "2026-11-06T10:20:00.000Z", 0, 0],
	]);
	expect(
		found
			.slice(1)
			.every((d) => d.dialogId === null && d.category === "local-choice" && d.title === "local-choice entry"),
	).toBe(true);
	expect(JSON.stringify(found)).not.toContain("Agent");
	// The first-sent cache keeps each apart, so sending the asked one first leaves the unasked one at index 1 to keep.
	const dir = tempDir();
	firstSent([found[0]!], dir, true);
	const later = found.map((d) => ({ ...d, load: { ...d.load, waiting: 5 } }));
	expect(firstSent(later, dir, true).map((d) => d.load.waiting)).toEqual([0, 5, 5, 5]);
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

test("Codex replies in one turn keep each dialog's own wait and each question's index", () => {
	const call = (call_id: string, timestamp: string, titles: string[]) => ({
		type: "response_item",
		timestamp,
		payload: {
			type: "function_call",
			name: "request_user_input_async",
			call_id,
			arguments: JSON.stringify({
				questions: titles.map((title) => ({ title, options: ["Yes", "No"] })),
			}),
		},
	});
	const reply = (id: string, index: number) => ({
		questionItemId: JSON.stringify(["request_user_input_async", id, index]),
		answer: "Yes",
	});
	const replies = [reply("first", 0), reply("first", 1), reply("second", 0)];
	const path = transcript(
		{
			type: "session_meta",
			payload: { id: "s1", cwd: "/w", source: "vscode", originator: "T3 Code" },
		},
		call("first", "2026-11-06T10:00:00Z", ["A?", "B?"]),
		call("second", "2026-11-06T10:00:02Z", ["C?"]),
		{
			type: "response_item",
			timestamp: "2026-11-06T10:00:03Z",
			payload: {
				role: "user",
				content: [
					{
						type: "input_text",
						text: `<send_user_message_question_reply>${JSON.stringify(replies)}</send_user_message_question_reply>`,
					},
				],
			},
		},
	);
	const found = read([path], "implementing", { harness: "codex" });
	expect(parseDecisions({ decisions: found }).decisions).toEqual(found);
	expect(found.map((d) => [d.index, d.dialogId, d.load.answerMs])).toEqual([
		[1, "first", 3000],
		[2, "first", 3000],
		[3, "second", 1000],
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

describe("afkUnsure", () => {
	const unsure = "- AFK (unsure): kept the cache — cheaper (alternatives: drop it)";

	test("counts each unsettled AFK (unsure) item in ## Decisions, loose about case and emphasis", () => {
		const body = [
			"Summary.",
			"",
			"## Decisions",
			"",
			unsure,
			"- AFK: renamed the flag — clearer (alternatives: keep it)",
			"* **AFK (unsure):** split the module",
			"  1. afk (Unsure): nested under another item",
			"- Agent: kept the old test",
			"",
			"## Follow-ups",
		].join("\n");
		expect(afkUnsure(body)).toBe(3);
	});

	test("skips items /quest-back rewrote to Maintainer:", () => {
		const settled = "## Decisions\n\n- Maintainer: kept the cache — cheaper (alternatives: drop it)\n";
		expect(afkUnsure(settled)).toBe(0);
		expect(afkUnsure(`${settled}${unsure}\n`)).toBe(1);
	});

	test("skips examples in code fences, lines outside ## Decisions, and continuation lines", () => {
		const body = [
			unsure,
			"",
			"## Waiting",
			"",
			unsure,
			"",
			"## Decisions",
			"",
			"```md",
			unsure,
			"```",
			"~~~",
			unsure,
			"~~~",
			"- Agent: wrapped onto a lazy line",
			"AFK (unsure): not an item of its own",
			"",
			"### Notes",
			"",
			"Prose mentioning AFK (unsure): is no item.",
			"",
			"## Plan",
			"",
			unsure,
		].join("\n");
		expect(afkUnsure(body)).toBe(0);
		expect(afkUnsure(body.replace("## Plan", "### Plan"))).toBe(1);
	});

	test("reads no ## Decisions heading inside a fence as the section", () => {
		expect(afkUnsure(`\`\`\`\n## Decisions\n\n${unsure}\n\`\`\`\n`)).toBe(0);
		expect(afkUnsure("No sections.")).toBe(0);
	});
});

test("T3-only decisions keep their slots and wait without sharing wording", () => {
	const root = tempDir();
	initRepository(root);
	configure(root, { "remote.origin.url": "https://github.com/acme/proj.git" });
	const state = join(root, "statev2.sqlite");
	t3State(state, root, [], undefined, "antigravity", "s1");
	dialog(state, "d");
	const s = session([], { harness: "agy" });
	const read = () =>
		sessionDecisions({
			session: s,
			repository: "acme/proj",
			record: record("interactive", []),
			answers: sessionAnswers(s, "acme/proj", projectedAnswers(state, new Set(["acme/proj"]), []))!,
			posts: [],
			pulls: [],
			history: new Map(),
			known: ["acme/proj"],
		});
	const dir = tempDir();
	const sent = firstSent(read(), dir, true);
	expect(sent.map((d) => [d.index, d.dialogId, d.answer, d.load.answerMs])).toEqual([
		[1, "d", "agreed", 60000],
		[2, "d", "other-option", 60000],
	]);
	expect(JSON.stringify(sent)).not.toMatch(/Private|Green|Blue/);
	expect(firstSent(read(), dir, true)).toEqual(sent);
	expect(sessionAnswers(s, "acme/other", projectedAnswers(state, new Set(["acme/other"]), []))).toBeNull();
});

test("a coordinator's question is named by what its options offer, whatever skill it ran", () => {
	const PR = "https://github.com/acme/proj/pull/7";
	const cases: [string, string[], string][] = [
		["https://github.com/acme/proj/issues/3 crashes", ["(Recommended) Plan: fix it", "Close"], "import"],
		[`Take over ${PR}?`, ["Take it over (Recommended)", "Skip"], "takeover"],
		[`${PR} is superseded`, ["Close it (Recommended)", "Leave it open"], "pr-close"],
		[`Land the release PR ${PR}?`, ["Merge it (Recommended)", "Hold it"], "merge-pick"],
		["quest/m1/a.md waits on a sign-in", ["Do it now (Recommended)", "Done", "Skip"], "maintainer-action"],
		["Resume quest/m1/a.md?", ["Keep paused (Recommended)", "Delete the quest"], "quest-drop"],
		["quest/m1/a.md: which store?", ["R2 (Recommended)", "D1"], "quest-waiting"],
		[`${PR}: which store?`, ["R2 (Recommended)", "D1"], "pr-decision"],
		["Round 1: which outcome?", ["Confirm this Goal (Recommended)", "Narrow it"], "plan"],
		["Which store?", ["R2 (Recommended)", "D1"], "scope"],
	];
	for (const [text, options, category] of cases) {
		const path = transcript(
			skillTurn("2026-11-06T09:00:00Z", "quest-run"),
			...asked("q", "2026-11-06T09:01:00Z", 1_000, [question(text, "Pick", options)], { [text]: options[0]! }),
		);
		expect(read([path], "coordinating").map((d) => [text, d.category, d.answer])).toEqual([[text, category, "agreed"]]);
	}
});

test("an Antigravity answer T3 recorded counts under the skill its log last loaded before asking", () => {
	const root = tempDir();
	initRepository(root);
	configure(root, { "remote.origin.url": "https://github.com/acme/proj.git" });
	const state = join(root, "statev2.sqlite");
	t3State(state, root, [], undefined, "antigravity", "s1");
	dialog(state, "d");
	const load = (created_at: string, skill: string) => ({
		created_at,
		tool_calls: [{ name: "run_command", args: { CommandLine: `"quest skill ${skill}"` } }],
	});
	const log = transcript(
		load("2026-11-06T09:00:00Z", "run"),
		load("2026-11-06T09:30:00Z", "import"),
		load("2026-11-06T10:00:30Z", "plan"),
	);
	const answers = sessionAnswers(
		session([log], { harness: "agy" }),
		"acme/proj",
		projectedAnswers(state, new Set(["acme/proj"]), []),
	)!;
	expect(answers.map((a) => a.skill)).toEqual(["quest-import", "quest-import"]);
});

test("a recommendation marked first, as Antigravity marks it, still compares with the pick", () => {
	const ask = (pick: string) =>
		transcript(
			...asked("q", "2026-11-06T09:01:00Z", 1_000, [question("Which store?", "Store", ["(Recommended) R2", "D1"])], {
				"Which store?": pick,
			}),
		);
	expect(["(Recommended) R2", "R2", "D1"].map((pick) => read([ask(pick)])[0]!.answer)).toEqual([
		"agreed",
		"agreed",
		"other-option",
	]);
});
