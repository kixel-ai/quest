import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { type DecisionRecord, type Role, type SessionRecord, parseDecisions } from "../src/core";
import { askedDecisions, decisionRows, waitingItems, wilson } from "../src/cli/decisions";
import type { Pull, Session } from "../src/cli/usage";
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
const record = (role: Role, pulls: number[]) => ({ role, pulls }) as SessionRecord;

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
	"- Implementer: Claude Code, claude-opus-5-5, high effort (arm A, cohort advisor-2026-11)",
].join("\n");

function transcript(...records: object[]): string {
	const path = join(tempDir(), "s1.jsonl");
	writeFileSync(path, lines(...records));
	return path;
}

const read = (files: string[], role: Role = "implementing", extra: Partial<Session> = {}) =>
	askedDecisions({
		repository: "acme/proj",
		session: session(files, extra),
		record: record(role, [7]),
		pulls: [pull(7, BODY)],
		rulesVersion: "v1",
	});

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
		const base = { repository: "acme/proj", number: 7, session: "s1", outcome: null, disputes: [], surfaced: true };
		expect(found).toEqual([
			{
				...base,
				index: 1,
				at: "2026-11-06T09:02:30.000Z",
				title: "Store: Which store keeps the log?",
				actor,
				category: "scope",
				recommended: "R2",
				picked: "R2",
				answer: "agreed",
				load: { prompts: 1, waiting: 2, answerMs: 90_000 },
				rulesVersion: "v1",
			},
			{
				...base,
				index: 2,
				at: "2026-11-06T09:02:30.000Z",
				title: "Wire: Which wire shape?",
				actor,
				category: "public-api",
				recommended: "JSON",
				picked: null,
				answer: "override",
				load: { prompts: 2, waiting: 2, answerMs: 90_000 },
				rulesVersion: "v1",
			},
			{
				...base,
				index: 3,
				at: "2026-11-06T09:06:05.000Z",
				title: "Pick: Pick #7?",
				actor,
				category: "merge-pick",
				recommended: "/quest-merge",
				picked: "/quest-advice",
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
		expect(read([path]).map((d) => [d.category, d.recommended, d.picked, d.answer])).toEqual([
			["plan", "linux, macos", "linux, macos", "agreed"],
			["follow-up", "Keep", "Explain it first", null],
			["plan", null, "b", null],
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
		const [found] = askedDecisions({
			repository: "acme/proj",
			session: session([path]),
			record: record("coordinating", [7, 8]),
			pulls: [pull(7, BODY)],
			rulesVersion: "v1",
		});
		expect(found).toMatchObject({ number: null, load: { prompts: 1, waiting: 0, answerMs: 1 } });
	});
});

test("waitingItems counts the top-level items of ## Waiting only", () => {
	expect(waitingItems(BODY)).toBe(2);
	expect(waitingItems("## Summary\n\n- a\n")).toBe(0);
});

test("wilson gives the 95% score interval, none without trials", () => {
	expect(wilson(0, 0)).toBeNull();
	const { low, high } = wilson(8, 10)!;
	expect(low).toBeCloseTo(0.4902, 4);
	expect(high).toBeCloseTo(0.9433, 4);
	expect(wilson(5, 5)!.high).toBe(1);
	expect(wilson(0, 5)!.low).toBeCloseTo(0, 10);
});

test("decisionRows groups by rules, category, and asker, counting answers, PRs, and the median wait", () => {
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
		outcome: null,
		load: { prompts: index, waiting: 0, answerMs: 1_000 * index },
		disputes: [],
		rulesVersion: "v1",
		...extra,
	});
	const rows = decisionRows([
		decision(1, {}),
		decision(2, { answer: "other-option", number: 8 }),
		decision(3, { answer: null, recommended: null, load: { prompts: 3, waiting: 0, answerMs: null } }),
		decision(4, { answer: "override", number: null }),
		decision(5, { category: "merge-pick" }),
		decision(6, { rulesVersion: "v2" }),
	]);
	expect(rows.map((r) => [r.rulesVersion, r.category, r.asked, r.pulls, r.answered, r.agreed])).toEqual([
		["v1", "merge-pick", 1, 1, 1, 1],
		["v1", "scope", 4, 2, 3, 1],
		["v2", "scope", 1, 1, 1, 1],
	]);
	expect(rows[1]).toMatchObject({ otherOption: 1, override: 1, medianAnswerMs: 2_000 });
	expect(rows[1]!.agreement).toEqual(wilson(1, 3));
});
