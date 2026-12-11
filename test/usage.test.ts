import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { causeLines, culprits } from "../packages/cli/src/breakage";
import { wilson } from "../packages/cli/src/decisions";
import { ranModel } from "../packages/cli/src/land-fix";
import { fixes } from "../packages/cli/src/land-fixer";
import { implementer } from "../packages/cli/src/models-record";
import type { Risk, Round, Tally } from "../packages/cli/src/review";
import {
	classifierSessions,
	parseReview,
	reviewSessions,
} from "../packages/cli/src/review-record";
import {
	reachBranch,
	saveRouting,
	saveStarted,
} from "../packages/cli/src/routing";
import {
	causes,
	escapes,
	fold,
	type Pull,
	parseSessions,
	type Session,
	share,
	unheaded,
	usage,
	usageDependencies,
	usageLines,
} from "../packages/cli/src/usage";
import type { LoggedWait } from "../packages/cli/src/waits";
import type { Routing, Size } from "../packages/core/src/core";
import { tempDir } from "./fixture";
import { reviewRecord } from "./review-body";
import { stubEnv, unstubAllEnvs } from "./stubs";

const THREAD = "01a1b8e8-8fca-7793-99d1-062f41f8a7b0";
const CLAUDE = "0d8d9084-40a0-48e2-921b-8ba0d67baa2f";
const OTHER = "961c731d-399c-46c5-81ef-069105f87cc4";
const OWNED = "f1913a12-44c4-438c-a9d9-06e5b1192c04";
const GONE = "83a08f0e-6ef1-4b41-ad0c-58b37fc993f8";
const BOTH = "5d2c7f3e-8a41-4b6e-9f0d-2c6a1e7b4d93";
const REMOTE = "a1c2e3f4-0000-4000-8000-000000000001";
const ITERATE = "11111111-1111-1111-1111-111111111111";
const HELPER = "33333333-3333-3333-3333-333333333333";
const CHECKER = "44444444-4444-4444-4444-444444444444";

// Checkouts since deleted: directories the test created and removed, so no host path of the same name is read.
const removed = () => {
	const path = tempDir();
	rmSync(path, { recursive: true });
	return path;
};
const WORK = removed();
const OTHER_WORK = removed();

/** A session as `token-max sessions` prints it, on one model and effort. */
const exported = (
	session: string,
	model: string,
	effort: string,
	cost: number,
	extra: object = {},
) => ({
	host: null,
	harness: model.startsWith("gpt") ? "codex" : "claude",
	session,
	parent: null,
	review: false,
	cwd: WORK,
	repositories: ["https://github.com/acme/proj.git"],
	repositoriesSource: "checkout",
	branches: [
		{
			name: "quest/m0/a",
			first: "2026-11-06T10:05:00Z",
			last: "2026-11-06T10:06:00Z",
		},
	],
	start: "2026-11-06T10:05:00Z",
	end: "2026-11-06T10:06:00Z",
	models: [
		{
			model,
			effort,
			requests: 3,
			inputTokens: 10,
			cacheWriteTokens: 20,
			cacheReadTokens: 30,
			outputTokens: 40,
			costUsd: cost,
			complete: true,
		},
	],
	costUsd: cost,
	complete: true,
	skippedLines: 0,
	files: [],
	...extra,
});

const parse = (...rows: object[]) =>
	parseSessions(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

describe("parseSessions", () => {
	test("reads each session's host, ID, repositories, branches, and spend per model and effort", () => {
		const [session] = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 0.5, {
				host: "box",
				repositories: [
					"https://github.com/Acme/Proj.git",
					"https://gitlab.com/acme/proj.git",
				],
			}),
		);
		expect(session).toEqual({
			host: "box",
			harness: "codex",
			id: THREAD,
			parent: null,
			review: false,
			cwd: WORK,
			recorded: false,
			repositories: ["acme/proj"],
			branches: [
				{
					name: "quest/m0/a",
					first: Date.parse("2026-11-06T10:05:00Z"),
					last: Date.parse("2026-11-06T10:06:00Z"),
				},
			],
			start: Date.parse("2026-11-06T10:05:00Z"),
			end: Date.parse("2026-11-06T10:06:00Z"),
			models: [
				{
					model: "gpt-6.2-sol",
					effort: "high",
					input: 10,
					cacheWrite: 20,
					cacheRead: 30,
					output: 40,
					cost: 0.5,
					complete: true,
				},
			],
			cost: 0.5,
			complete: true,
			skippedLines: 0,
			files: [],
		});
		// A session token-max could not resolve a repository, model, or ID for keeps the gap as null.
		const [unknown] = parse({
			...exported(THREAD, "gpt-6.2-sol", "high", 1, {
				repositories: null,
				session: null,
			}),
			models: [
				{
					...exported(THREAD, "x", "y", 1).models[0],
					model: null,
					effort: null,
				},
			],
		});
		expect([
			unknown!.id,
			unknown!.repositories,
			unknown!.models[0]!.model,
		]).toEqual([null, null, null]);
	});

	test("leaves out sessions of harnesses quest cannot read, which saved advice covers for agy", () => {
		const rows = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 1),
			{ ...exported(THREAD, "gemini", "high", 1), harness: "antigravity" },
			{ ...exported(THREAD, "x", "high", 1), harness: "opencode" },
		);
		expect(rows.map((row) => row.harness)).toEqual(["codex"]);
		expect(() =>
			parse({ ...exported(THREAD, "x", "high", 1), harness: null }),
		).toThrow(/a harness/);
	});

	test("fails on a session missing a field, and on a line that is not JSON", () => {
		const { skippedLines: _, ...missing } = exported(
			THREAD,
			"gpt-6.2-sol",
			"high",
			1,
		);
		expect(() => parse(missing)).toThrow(/skipped line count/);
		expect(() =>
			parse(exported(THREAD, "gpt-6.2-sol", "high", 1, { start: "soon" })),
		).toThrow(/a start/);
		expect(() => parseSessions('{"host"\n')).toThrow();
	});
});

describe("fold", () => {
	test("keeps each session's costliest copy across hosts, and leaves alone sessions without an ID", () => {
		const [here, there, alone, anonymous, again] = parse(
			exported(CLAUDE, "claude-opus-5-5", "high", 2),
			exported(CLAUDE, "claude-opus-5-5", "high", 5, { host: "box" }),
			exported(OTHER, "claude-opus-5-5", "high", 1, { host: "box" }),
			exported(THREAD, "gpt-6.2-sol", "high", 1, { session: null }),
			exported(THREAD, "gpt-6.2-sol", "high", 1, {
				session: null,
				host: "box",
			}),
		);
		const { kept, dropped } = fold([here!, there!, alone!, anonymous!, again!]);
		expect(kept).toEqual([there, alone, anonymous, again]);
		expect(dropped).toEqual([here]);
	});
});

describe("causes", () => {
	const repository = { owner: "moq-dev", repo: "moq" };
	const link = (n: number) =>
		`[moq-dev/moq#${n}](https://github.com/moq-dev/moq/pull/${n})`;
	const body = (section: string) =>
		`Fix.\n\n## Caused by\n\n${section}\n\n## Models\n\n- Size: S\n`;

	test("counts only a bullet that opens with a culprit and says why or who found it", () => {
		// The shapes the 2026-11-11 mistake audit found counted by mistake, from moq-dev/moq's PRs.
		expect(
			causes(
				body(`No bug on \`main\`; the \`release\` fix is ${link(8469)}.`),
				repository,
			),
		).toEqual([]);
		expect(
			causes(
				body(
					`- No single PR: see ${link(8441)}.\n\nMerged \`main\`: ${link(8441)}.`,
				),
				repository,
			),
		).toEqual([]);
		expect(
			causes(
				body(`None: new coverage for the models ${link(8447)} added.`),
				repository,
			),
		).toEqual([]);
		expect(
			causes(
				body(`- ${link(8054)} - \`ready\` waits (fixed by ${link(8351)})`),
				repository,
			),
		).toEqual([8054]);
		expect(
			causes(
				body(`- ${link(8459)} put a shaper profile among the fixtures.`),
				repository,
			),
		).toEqual([]);
		// Another repository's culprit is out of scope. The link's visible reference names the culprit.
		expect(
			causes(
				body(
					`- [moq-dev/quest#494](https://github.com/moq-dev/quest/pull/494) - a gap`,
				),
				repository,
			),
		).toEqual([]);
		expect(
			causes(
				body(
					`- [moq-dev/moq#1](https://github.com/moq-dev/moq/pull/2) - mismatch`,
				),
				repository,
			),
		).toEqual([1]);
		expect(
			causes(
				body(`- ${link(7)} - one\r\n- ${link(8)} - two\n- ${link(7)} - again`),
				repository,
			),
		).toEqual([7, 8]);
		expect(causes(`- ${link(7)} - outside the section`, repository)).toEqual(
			[],
		);
	});

	test.each(["-", "*", "+", "1.", "1)"])(
		"reads %s bullets with bare references and alternate separators",
		(bullet) => {
			const section = [
				"MOQ-DEV/moq#1 - first line\n  continued (found by reviewer Pullfrog; incident deploy 42)",
				link(2) + " \u2013 en dash",
				"moq-dev/moq#3 \u2014 em dash",
				"moq-dev/moq#4 : colon",
				"moq-dev/moq#5 (found by canary)",
			];
			expect(
				causeLines(
					body(section.map((line) => bullet + " " + line).join("\n")),
					{
						owner: "Moq-Dev",
						repo: "Moq",
					},
				),
			).toEqual([
				{
					number: 1,
					found: "reviewer",
					reviewer: "Pullfrog",
					severity: null,
					incident: "deploy 42",
					replaces: null,
				},
				{
					number: 2,
					found: null,
					reviewer: null,
					severity: null,
					incident: null,
					replaces: null,
				},
				{
					number: 3,
					found: null,
					reviewer: null,
					severity: null,
					incident: null,
					replaces: null,
				},
				{
					number: 4,
					found: null,
					reviewer: null,
					severity: null,
					incident: null,
					replaces: null,
				},
				{
					number: 5,
					found: "canary",
					reviewer: null,
					severity: null,
					incident: null,
					replaces: null,
				},
			]);
		},
	);

	test("reads who found it and the incident it closes from the parenthesis ending the line", () => {
		const read = (line: string) =>
			causeLines(body(`- ${link(7)} - ${line}`), repository)[0];
		expect(
			read("lost a frame (found by canary; incident https://alerts.example/1)"),
		).toEqual({
			number: 7,
			found: "canary",
			reviewer: null,
			severity: null,
			incident: "https://alerts.example/1",
			replaces: null,
		});
		expect(
			read(
				`lost a frame (found by person; replaces https://github.com/moq-dev/moq/pull/9; incident x)`,
			),
		).toEqual({
			number: 7,
			found: "person",
			reviewer: null,
			severity: null,
			incident: "x",
			replaces: 9,
		});
		expect(
			read("lost a frame (replaces https://github.com/moq-dev/moq/pull/9)"),
		).toMatchObject({ replaces: 9 });
		expect(
			read(
				`lost a frame (replaces [moq-dev/moq#9](https://github.com/moq-dev/moq/pull/9))`,
			),
		).toMatchObject({
			replaces: 9,
		});
		// An unreadable replacement keeps the line's other parts.
		expect(
			read("lost a frame (found by queue; replaces #9; incident x)"),
		).toEqual({
			number: 7,
			found: "queue",
			reviewer: null,
			severity: null,
			incident: "x",
			replaces: null,
		});
		// Each line keeps the fix it replaces, though the culprits fold the lines together.
		const two = body(
			`- ${link(7)} - a (replaces https://github.com/moq-dev/moq/pull/9)\n- ${link(7)} - b (replaces https://github.com/moq-dev/moq/pull/8; incident x)`,
		);
		expect(causeLines(two, repository).map((line) => line.replaces)).toEqual([
			9, 8,
		]);
		expect(culprits(two, repository)).toEqual([
			{ number: 7, found: null, reviewer: null, severity: null, incident: "x" },
		]);
		// Another repository's PR replaces nothing here.
		expect(
			read("lost a frame (replaces https://github.com/moq-dev/quest/pull/9)"),
		).toMatchObject({
			replaces: null,
		});
		expect(read("lost a frame (incident deploy 42)\r")).toMatchObject({
			found: null,
			incident: "deploy 42",
		});
		expect(read("lost a frame (found by the Queue)")).toMatchObject({
			found: "queue",
			incident: null,
		});
		// Only a parenthesis ending the line counts, and only a known finder.
		expect(read("lost a frame (found by canary) on deploy")).toMatchObject({
			found: null,
			incident: null,
		});
		expect(read("lost a frame (found by luck)")).toMatchObject({
			found: null,
			incident: null,
		});
		// One fix closing two incidents of one culprit closes both, its line naming none dropped; the culprit counts once.
		const lines = body(
			`- ${link(7)} - lost a frame (incident a)\n- ${link(7)} - again (found by person; incident b)\n- ${link(7)} - plain\n- ${link(7)} - dup (incident a)\n- ${link(8)} - other`,
		);
		expect(culprits(lines, repository)).toEqual([
			{ number: 7, found: null, reviewer: null, severity: null, incident: "a" },
			{
				number: 7,
				found: "person",
				reviewer: null,
				severity: null,
				incident: "b",
			},
			{
				number: 8,
				found: null,
				reviewer: null,
				severity: null,
				incident: null,
			},
		]);
		expect(causes(lines, repository)).toEqual([7, 8]);
	});

	test("keeps the reviewer a reviewer finder names, with or without an incident after it", () => {
		const read = (line: string) =>
			culprits(body(`- ${link(7)} - ${line}`), repository);
		expect(read("lost a frame (found by reviewer Pullfrog)")).toEqual([
			{
				number: 7,
				found: "reviewer",
				reviewer: "Pullfrog",
				severity: null,
				incident: null,
			},
		]);
		expect(
			read("lost a frame (found by reviewer Pullfrog; incident 123)"),
		).toEqual([
			{
				number: 7,
				found: "reviewer",
				reviewer: "Pullfrog",
				severity: null,
				incident: "123",
			},
		]);
		expect(
			read(
				"lost a frame (found by the reviewer Claude Code; replaces https://github.com/moq-dev/moq/pull/9)",
			),
		).toEqual([
			{
				number: 7,
				found: "reviewer",
				reviewer: "Claude Code",
				severity: null,
				incident: null,
			},
		]);
		// A bare reviewer names none, and another finder still reads as before.
		expect(read("lost a frame (found by reviewer)")).toEqual([
			{
				number: 7,
				found: "reviewer",
				reviewer: null,
				severity: null,
				incident: null,
			},
		]);
		expect(read("lost a frame (found by person; incident 123)")).toEqual([
			{
				number: 7,
				found: "person",
				reviewer: null,
				severity: null,
				incident: "123",
			},
		]);
		// Only a reviewer takes a name. A name in its own parenthesis keeps the group from being a finder.
		expect(read("lost a frame (found by canary deploy; incident 123)")).toEqual(
			[
				{
					number: 7,
					found: "canary",
					reviewer: null,
					severity: null,
					incident: "123",
				},
			],
		);
		expect(read("lost a frame (found by reviewer (Pullfrog))")).toEqual([
			{
				number: 7,
				found: null,
				reviewer: null,
				severity: null,
				incident: null,
			},
		]);
	});

	test("reads a severity with or without a finder and an incident around it", () => {
		const read = (line: string) =>
			culprits(body(`- ${link(7)} - ${line}`), repository)[0];
		expect(read("lost a frame (severity medium)")).toEqual({
			number: 7,
			found: null,
			reviewer: null,
			severity: "medium",
			incident: null,
		});
		expect(
			read(
				"lost a frame (found by reviewer Pullfrog; severity High; incident 123)",
			),
		).toEqual({
			number: 7,
			found: "reviewer",
			reviewer: "Pullfrog",
			severity: "high",
			incident: "123",
		});
		expect(read("lost a frame (found by check; severity low)")).toMatchObject({
			found: "check",
			severity: "low",
		});
		// A line without one, or with a severity outside the scale, still parses with none.
		expect(read("lost a frame (found by check; incident 123)")).toMatchObject({
			found: "check",
			severity: null,
		});
		expect(read("lost a frame (found by check; severity SEV-1)")).toMatchObject(
			{ found: "check", severity: null },
		);
	});

	test.each([
		[
			"https://alerts.example/42?region=us;attempt=1",
			"https://alerts.example/42?region=us;attempt=2",
		],
		["checkout outage; severity SEV-1", "checkout outage; severity SEV-2"],
		["checkout outage; replaces #1", "checkout outage; replaces #2"],
	])("keeps semicolons in incident IDs such as %s", (first, second) => {
		const claims = body(
			[
				"- moq-dev/moq#7 - first (found by canary; incident " +
					first +
					"; severity low)",
				"- moq-dev/moq#7 - second (found by canary; incident " + second + ")",
			].join("\n"),
		);
		expect(
			culprits(claims, repository).map(({ incident }) => incident),
		).toEqual([first, second]);
	});
});

describe("escapes", () => {
	const repository = { owner: "acme", repo: "proj" };
	const day = (n: number) =>
		Date.parse("2026-11-01T00:00:00Z") + n * 86_400_000;
	const fix = (culprit: number, tail = "") =>
		`## Caused by\n\n- [acme/proj#${culprit}](https://github.com/acme/proj/pull/${culprit}) - broke it${tail}\n`;
	const pull = (
		number: number,
		state: Pull["state"],
		created: number,
		closed: number | null,
		body = "",
	): Pull => ({
		number,
		url: `https://github.com/acme/proj/pull/${number}`,
		title: `PR ${number}`,
		branch: `b${number}`,
		repository: "acme/proj",
		state,
		draft: false,
		created: day(created),
		closed: closed === null ? null : day(closed),
		body,
	});
	const culprit = pull(1, "merged", -1, 0);
	const trusted = async () => true;
	const judged = async (
		pulls: Pull[],
		now: number,
		canPush: (pull: Pull) => Promise<boolean> = trusted,
	) =>
		(
			await escapes(
				[culprit, ...pulls],
				repository,
				day(-10),
				day(now),
				canPush,
			)
		).get(1);

	test("counts a fix still open by its opening, within each window", async () => {
		expect(await judged([pull(2, "open", 6, null, fix(1))], 7)).toEqual({
			7: true,
			28: null,
		});
		expect(await judged([pull(2, "open", 8, null, fix(1))], 28)).toEqual({
			7: false,
			28: true,
		});
		// A PR merged fewer than a window's days ago has no result for it, nor does an unmerged one.
		expect(await judged([pull(2, "open", 1, null, fix(1))], 6)).toEqual({
			7: null,
			28: null,
		});
		expect(
			(
				await escapes(
					[pull(3, "open", 0, null)],
					repository,
					day(-10),
					day(30),
					trusted,
				)
			).get(3),
		).toEqual({
			7: null,
			28: null,
		});
		// Merged before the listing starts, its fixes may predate it, so it is not judged.
		expect(
			(await escapes([culprit], repository, day(1), day(30), trusted)).get(1),
		).toEqual({ 7: null, 28: null });
		// A fix opened before its culprit merged, such as a stacked PR, found no escape.
		expect(await judged([pull(2, "merged", -1, 3, fix(1))], 30)).toEqual({
			7: false,
			28: false,
		});
	});

	test("keeps a superseded fix's opening and drops an abandoned one", async () => {
		const closed = pull(2, "closed", 6, 9, fix(1, " (incident a)"));
		// Replaced the day it closed, by a fix sharing its incident or naming it.
		expect(
			await judged(
				[closed, pull(3, "merged", 9, 10, fix(1, " (incident a)"))],
				30,
			),
		).toEqual({
			7: true,
			28: true,
		});
		const named = fix(1, " (replaces https://github.com/acme/proj/pull/2)");
		expect(
			await judged(
				[pull(2, "closed", 6, 9), pull(3, "open", 9, null, named)],
				30,
			),
		).toMatchObject({ 7: true });
		// The closed fix blamed another PR for the same incident.
		const blamed = `## Caused by\n\n- [acme/proj#5](https://github.com/acme/proj/pull/5) - wrong (incident a)\n`;
		expect(
			await judged(
				[
					pull(2, "closed", 6, 9, blamed),
					pull(3, "merged", 9, 10, fix(1, " (incident a)")),
				],
				30,
			),
		).toEqual({
			7: true,
			28: true,
		});
		// A shared incident ties back only to a fix opened earlier: a later attempt, abandoned, lends its chain nothing.
		const later = pull(
			4,
			"closed",
			12,
			13,
			fix(5, " (replaces https://github.com/acme/proj/pull/2; incident a)"),
		);
		expect(
			await judged(
				[
					pull(2, "closed", 6, 7),
					pull(3, "merged", 9, 10, fix(1, " (incident a)")),
					later,
				],
				30,
			),
		).toEqual({
			7: false,
			28: true,
		});
		// A later fix taking over one incident inherits only that line's replacement, not its sibling line's.
		const sibling = `${fix(1, " (replaces https://github.com/acme/proj/pull/3; incident x)")}- [acme/proj#1](https://github.com/acme/proj/pull/1) - also (replaces https://github.com/acme/proj/pull/2)\n`;
		const takeover = [
			pull(2, "closed", 6, 7),
			pull(3, "closed", 8, 9),
			pull(4, "closed", 9, 11, sibling),
		];
		expect(
			await judged(
				[...takeover, pull(5, "open", 12, null, fix(1, " (incident x)"))],
				30,
			),
		).toEqual({
			7: false,
			28: true,
		});
		// A fix two paths reach is followed for each of its own lines: here only its incident x line replaces #2.
		const both = `${fix(1, " (replaces https://github.com/acme/proj/pull/2; incident x)")}- [acme/proj#1](https://github.com/acme/proj/pull/1) - also (incident y)\n`;
		const twice = `${fix(1, " (incident y)")}- [acme/proj#1](https://github.com/acme/proj/pull/1) - also (incident x)\n`;
		const paths = [
			pull(2, "closed", 6, 7),
			pull(3, "closed", 8, 9, both),
			pull(4, "closed", 9, 10, twice),
		];
		const over = fix(1, " (replaces https://github.com/acme/proj/pull/4)");
		expect(
			await judged([...paths, pull(6, "open", 12, null, over)], 30),
		).toMatchObject({ 7: true });
		// Abandoned, it counts for nothing, nor backdates a later fix of the same culprit for another incident.
		expect(await judged([closed], 30)).toEqual({ 7: false, 28: false });
		expect(
			await judged(
				[closed, pull(3, "merged", 9, 10, fix(1, " (incident b)"))],
				30,
			),
		).toEqual({
			7: false,
			28: true,
		});
	});

	test("adopts only the opening of an explicitly replaced untrusted fix", async () => {
		const earlier = pull(2, "closed", 6, 7, fix(1, " (incident a)"));
		const later = pull(
			3,
			"closed",
			8,
			9,
			fix(1, " (incident a; replaces https://github.com/acme/proj/pull/2)"),
		);
		const untrusted = async () => false;
		const merged = (note: string) => pull(4, "merged", 9, 10, fix(1, note));
		expect(
			await judged([earlier, later, merged(" (incident a)")], 30, untrusted),
		).toMatchObject({ 7: false });
		expect(
			await judged(
				[
					earlier,
					later,
					merged(" (replaces https://github.com/acme/proj/pull/3)"),
				],
				30,
				untrusted,
			),
		).toMatchObject({ 7: false });
		expect(
			await judged(
				[earlier, merged(" (replaces https://github.com/acme/proj/pull/2)")],
				30,
				untrusted,
			),
		).toMatchObject({ 7: true });
	});

	test("only checks permissions for claims that could add an escape in a mature window", async () => {
		const forbidden = async ({ number }: Pull) => {
			throw new Error(`permission of #${number} is unavailable`);
		};
		const late = pull(3, "open", 10, null, fix(1, " (incident a)"));
		const closedLate = pull(2, "closed", 9, 10, fix(1, " (incident a)"));
		expect(await judged([late, closedLate], 11, forbidden)).toEqual({
			7: false,
			28: null,
		});
		const closedEarly = pull(2, "closed", 6, 7);
		const replacement = pull(
			3,
			"merged",
			10,
			11,
			fix(1, " (replaces https://github.com/acme/proj/pull/2)"),
		);
		expect(await judged([closedEarly, replacement], 30, forbidden)).toEqual({
			7: true,
			28: true,
		});
	});

	test("leaves a window unknown when an unread fix could have opened it, unless a trusted fix settles it", async () => {
		const unread = (pulls: Pull[], numbers: number[], now = 30) =>
			escapes(
				[culprit, ...pulls],
				repository,
				day(-10),
				day(now),
				trusted,
				undefined,
				new Set(numbers),
			).then((result) => result.get(1));
		const redacted = (created: number) =>
			pull(9, "merged", created, created + 1);
		expect(await unread([redacted(5)], [9])).toEqual({ 7: null, 28: null });
		expect(await unread([redacted(10)], [9])).toEqual({ 7: false, 28: null });
		// Opened before the culprit merged, it can open no window of its own.
		expect(await unread([redacted(-1)], [9])).toEqual({ 7: false, 28: false });
		// An earlier closed PR inside the window could be what it replaced, whatever that PR names.
		expect(await unread([pull(2, "closed", 3, 4), redacted(20)], [9])).toEqual({
			7: null,
			28: null,
		});
		expect(
			await unread([pull(2, "closed", 21, 22), redacted(20)], [9]),
		).toEqual({ 7: false, 28: null });
		// A PR opened before the culprit merged can replace one opened while it was open.
		expect(
			await unread([pull(2, "closed", 3, 4), pull(9, "merged", -1, 10)], [9]),
		).toEqual({ 7: null, 28: null });
		// A trusted fix still establishes the escape.
		expect(
			await unread([pull(3, "merged", 2, 3, fix(1)), redacted(5)], [9]),
		).toEqual({ 7: true, 28: true });
		// The culprit's own unread body decides nothing about it.
		expect(await unread([], [1])).toEqual({ 7: false, 28: false });
	});
});

describe("PR records", () => {
	const round: Round = {
		reviewer: "codex",
		model: "gpt-6.2-sol",
		effort: "high",
		branch: "quest/m0/a",
		size: "L",
		sizeFrom: "quest/m0/a.md",
		session: THREAD,
		round: 3,
		base: { ref: "origin/main", sha: "a".repeat(40) },
		head: "b".repeat(40),
		usage: [],
		score: 7,
		rationale: "One gap.",
		recommendation: null,
		findings: [
			{
				file: "src/a.ts",
				line: 4,
				severity: "medium",
				title: "Misses a case",
				body: "b",
			},
		],
		notes: [],
		earlier: {
			head: "c".repeat(40),
			findings: [
				{
					file: "a",
					line: null,
					severity: "high",
					title: "x",
					body: "b",
					number: 1,
					disposition: "fixed",
					reason: "done",
				},
				{
					file: "b",
					line: 2,
					severity: "low",
					title: "y",
					body: "b",
					number: 2,
					disposition: "refuted",
					reason: "holds",
				},
				{
					file: "c",
					line: 3,
					severity: "low",
					title: "z",
					body: "b",
					number: 3,
					disposition: "fixed",
					reason: "done",
				},
			],
		},
		unchanged: false,
	};

	// The second reviewer, in its own session.
	const second: Round = {
		...round,
		seat: "second",
		effort: "medium",
		session: "thread-2",
		round: 1,
		score: 10,
		findings: [],
		earlier: null,
	};

	const tally = (
		reviewer: Tally["reviewer"],
		rounds: number,
		findings: Tally["findings"],
		fixed: number,
		refuted: number,
	): Tally => ({
		reviewer,
		model: "m",
		effort: "high",
		rounds,
		findings,
		fixed,
		refuted,
	});
	const reason = "It changes what the library returns.";
	const risk: Risk = {
		tier: "medium",
		reason,
		classified: {
			tier: "medium",
			reason,
			by: { kind: "paths" },
			riskFile: null,
			usage: [],
		},
	};
	const at = {
		branch: round.branch,
		head: round.head,
		base: round.base,
		sized: { size: round.size, from: round.sizeFrom },
	};
	const tallies = [
		{
			...tally("codex", 3, { high: 1, medium: 1, low: 2 }, 2, 1),
			first: { high: 1, medium: 0, low: 1 },
		},
		{
			...tally("codex", 1, { high: 0, medium: 0, low: 0 }, 0, 0),
			seat: "second" as const,
		},
		// A left-out reviewer still names its session, so `quest usage` counts that session as reviewing.
		{
			...tally("claude", 2, { high: 2, medium: 0, low: 0 }, 1, 0),
			session: CLAUDE,
		},
	];

	const SKIP = {
		harness: "claude" as const,
		model: "claude-opus-5-5",
		effort: "high",
		reason: "usage limit, resets 2026-11-18T03:00:00Z",
	};

	test("reads back each reviewer's round and tally quest review records, after the land fixer's lines", () => {
		const body = `Summary.\n\n## Review\n\nmechanical fix by codex, gpt-6.2-sol, medium effort: \`merged\` (head ${"d".repeat(40)})\n\n${reviewRecord({ ...at, rounds: [round, second], tallies, risk, skipped: [SKIP] })}\n\n## Models\n\n- Size: L\n`;
		expect(body).toContain(
			"\n- Rounds: 3; first round 2 (high 1, low 1); findings 4 (high 1, medium 1, low 2): fixed 2, refuted 1, open 1\n",
		);
		// A reviewer the run skipped is named in the header, outside the blocks parseReview reads.
		expect(body).toContain(
			"\n- Skipped: Claude Code, claude-opus-5-5, high effort: usage limit, resets 2026-11-18T03:00:00Z\n\n- Reviewer: Codex,",
		);
		expect(parseReview(body)).toEqual([
			{
				harness: "Codex",
				model: "gpt-6.2-sol",
				effort: "high",
				seat: "pick",
				sessions: [THREAD],
				round: 3,
				score: 7,
				tally: {
					rounds: 3,
					first: { high: 1, medium: 0, low: 1 },
					findings: { high: 1, medium: 1, low: 2 },
					fixed: 2,
					refuted: 1,
					settled: 0,
					open: 1,
				},
				open: { high: 0, medium: 1, low: 0 },
			},
			{
				harness: "Codex",
				model: "gpt-6.2-sol",
				effort: "medium",
				seat: "second",
				sessions: ["thread-2"],
				round: 1,
				score: 10,
				tally: {
					rounds: 1,
					first: null,
					findings: { high: 0, medium: 0, low: 0 },
					fixed: 0,
					refuted: 0,
					settled: 0,
					open: 0,
				},
				open: { high: 0, medium: 0, low: 0 },
			},
			// A reviewer the run left out, such as the pick a new one replaced, keeps its tally.
			{
				harness: "Claude Code",
				model: "m",
				effort: "high",
				seat: "pick",
				sessions: [CLAUDE],
				round: null,
				score: null,
				tally: {
					rounds: 2,
					first: null,
					findings: { high: 2, medium: 0, low: 0 },
					fixed: 1,
					refuted: 0,
					settled: 0,
					open: 1,
				},
				open: { high: 0, medium: 0, low: 0 },
			},
		]);
		// An open finding keeps the head short; once no reviewer reports one, it is named in full.
		expect(body).not.toContain("b".repeat(40));
		// Claude's left-out tally still holds an open finding, which keeps it short too.
		const clean = [{ ...round, findings: [] }, second];
		expect(
			reviewRecord({ ...at, rounds: clean, tallies, risk, skipped: [] }),
		).not.toContain("b".repeat(40));
		const settledAll = [
			tally("codex", 3, { high: 1, medium: 1, low: 2 }, 3, 1),
			tallies[1]!,
		];
		expect(
			reviewRecord({
				...at,
				rounds: clean,
				tallies: settledAll,
				risk,
				skipped: [],
			}),
		).toContain(`- Head: ${"b".repeat(40)}\n`);
		expect(fixes(body)).toEqual(["codex, gpt-6.2-sol, medium effort"]);
		// The reviewer sessions read even from a record whose other lines this version cannot parse.
		const newer = body.replace(
			/^- Rounds: 3;/m,
			"- Rounds: 3; first round 1 (medium 1);",
		);
		expect(() => parseReview(newer)).toThrow("Rounds line is malformed");
		expect(reviewSessions(newer)).toEqual([THREAD, "thread-2", CLAUDE]);
		expect(classifierSessions(body)).toEqual([]);
		const classified = reviewRecord({
			...at,
			rounds: [round],
			tallies,
			skipped: [],
			risk: {
				...risk,
				classified: {
					...risk.classified,
					by: {
						kind: "model",
						harness: "codex",
						model: "gpt-6.2-sol",
						effort: "low",
						session: "k1",
					},
				},
			},
		});
		expect(classifierSessions(`## Review\n\n${classified}\n`)).toEqual(["k1"]);
		// Findings the maintainer accepted read back as settled, with the head named in full.
		const accepted = reviewRecord({
			...at,
			rounds: [round, second],
			tallies,
			risk,
			skipped: [],
			accepted: "Kept.",
		});
		expect(accepted).toContain(`- Head: ${"b".repeat(40)}\n`);
		expect(accepted).toContain("- Accepted by the maintainer: `Kept.`\n");
		expect(accepted).toContain("- Findings, accepted by the maintainer:\n");
		const [pick, , left] = parseReview(`## Review\n\n${accepted}\n`);
		expect(pick).toMatchObject({
			tally: { settled: 1, open: 0 },
			open: { high: 0, medium: 0, low: 0 },
		});
		expect(left).toMatchObject({ tally: { settled: 1, open: 0 } });
	});

	test("a record written before tallies has none, and a Rounds line that does not add up fails", () => {
		const record = reviewRecord({
			...at,
			rounds: [second],
			tallies: [tallies[1]!],
			risk,
			skipped: [],
		});
		const older = `## Review\n\n${record.replace(/^- Rounds: .*\n/m, "")}\n`;
		expect(parseReview(older)[0]!.tally).toBeNull();
		// The settled count `quest usage` prints reads back.
		const settled =
			"1; findings 2 (low 2): fixed 1, refuted 0, settled 1, open 0";
		expect(
			parseReview(
				`## Review\n\n${record.replace(/^- Rounds: .*$/m, `- Rounds: ${settled}`)}\n`,
			)[0]!.tally,
		).toEqual({
			rounds: 1,
			first: null,
			findings: { high: 0, medium: 0, low: 2 },
			fixed: 1,
			refuted: 0,
			settled: 1,
			open: 0,
		});
		for (const line of [
			"2; first round 1 (high 2); findings 2 (high 2): fixed 2, refuted 0, open 0",
			"2; first round 1 (severe 1); findings 1 (high 1): fixed 1, refuted 0, open 0",
			"1; findings 1 (high 1): fixed 0, refuted 0, open 0",
			"1; findings 2 (high 1): fixed 1, refuted 0, open 1",
			"1; findings 2 (low 2): fixed 1, refuted 0, settled 1, open 1",
			"1; findings 1 (severe 1): fixed 1, refuted 0, open 0",
			"one",
		])
			expect(() =>
				parseReview(
					`## Review\n\n${record.replace(/^- Rounds: .*$/m, `- Rounds: ${line}`)}\n`,
				),
			).toThrow(/Rounds line/);
	});

	test("a section no round wrote, or a fixer-only one, has no round", () => {
		expect(parseReview("## Review\n\nSkipped: pin bump.\n")).toEqual([]);
		// Text written by hand under the mark a round rewrote names no reviewer.
		expect(
			parseReview(
				"## Review\n\nRewritten by `quest review` after each round.\n\n- Head: 6c2ce3d381 (skipped review)\n- Skip: one reworded sentence.\n",
			),
		).toEqual([]);
		expect(
			parseReview(
				"## Review\n\nmechanical fix by quest land watch: `merged main` (head x)\n",
			),
		).toEqual([]);
		expect(
			fixes(
				"## Review\n\nmechanical fix by quest land watch: `merged main` (head x)\n",
			),
		).toEqual(["quest land watch"]);
		// Only a model's fixes count as land fixes: the watcher's base merge and a [land.generated] pass ran none.
		const body =
			"## Review\n\nmechanical fix by quest land watch: `merged main` (head x)\nmechanical fix by quest land generate: `regenerated nix` (head y)\nmechanical fix by Claude: `add the file` (head z)\n";
		expect(fixes(body).filter(ranModel)).toEqual(["Claude"]);
	});

	test("an Implementer line's own size follows its effort", () => {
		expect(
			implementer(
				"Implementer: Claude Code, claude-opus-5-5, low effort (iterate, XS)",
			),
		).toEqual({
			harness: "Claude Code",
			model: "claude-opus-5-5",
			effort: "low",
			size: "XS",
			arm: null,
			cohort: null,
			advisor: null,
		});
		expect(
			implementer("Implementer: Codex, gpt-6.2-sol, unknown effort"),
		).toEqual({
			harness: "Codex",
			model: "gpt-6.2-sol",
			effort: "unknown",
			size: null,
			arm: null,
			cohort: null,
			advisor: null,
		});
		expect(implementer("Implementer: someone")).toBeNull();
	});
});

describe("unheaded", () => {
	test("keeps waiting on the recorded upstream for a branch only the fork's PR heads", () => {
		const branches = [
			{
				name: "quest/m0/fork",
				first: "2026-11-06T10:05:00Z",
				last: "2026-11-06T10:06:00Z",
			},
		];
		// A Codex log records the upstream origin fetches from; its start names the fork origin pushes to.
		const [session] = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 1, {
				repositoriesSource: "recorded",
				branches,
			}),
		);
		const started = () => ({
			origin: "acme/proj",
			repositories: ["acme/proj", "fork/proj"],
			branch: null,
		});
		const fork: Pull = {
			number: 20,
			url: "https://github.com/acme/proj/pull/20",
			title: "",
			branch: "quest/m0/fork",
			repository: "fork/proj",
			state: "open",
			draft: false,
			created: Date.parse("2026-11-06T09:00:00Z"),
			closed: null,
			body: "",
		};
		const waiting = (pulls: Pull[]) =>
			unheaded([session!], [session!], pulls, undefined, started).get(session!);
		// Credited to the fork's PR, it still waits on the upstream, whose PR on the same branch would win.
		expect(waiting([fork])).toEqual([
			{
				name: "quest/m0/fork",
				first: Date.parse("2026-11-06T10:05:00Z"),
				repositories: ["acme/proj"],
			},
		]);
		// Once the upstream's PR opens there, nothing ranks above it.
		expect(
			waiting([fork, { ...fork, number: 21, repository: "acme/proj" }]),
		).toBeUndefined();
	});
});

describe("share", () => {
	const spend = (
		model: string,
		effort: string,
		cost: number,
		role?: "implementing" | "iterating",
	) => ({
		model,
		effort,
		input: 0,
		cacheWrite: 0,
		cacheRead: 0,
		output: 0,
		cost,
		complete: true,
		...(role ? { role } : {}),
	});
	const costs = (shares: Map<number, { cost: number; split: number }>) =>
		[...shares].map(([i, t]) => [i, t.cost, t.split]);

	test("tells seats of one model and effort apart by role, and splits what it cannot", () => {
		// An M writer on Opus medium and an S iterate on Opus medium: each session goes to its own seat.
		const seats = [
			{ model: "claude-opus-5-5", effort: "medium" },
			{ model: "claude-opus-5-5", effort: "medium" },
		];
		expect(
			costs(
				share(
					[
						spend("claude-opus-5-5", "medium", 4, "implementing"),
						spend("claude-opus-5-5", "medium", 2, "iterating"),
					],
					seats,
				),
			),
		).toEqual([
			[0, 4, 0],
			[1, 2, 0],
		]);
		// Spend of unknown effort goes to the line of its model.
		expect(
			costs(
				share(
					[spend("claude-opus-5-5", "unknown", 3, "iterating")],
					[{ model: "claude-opus-5-5", effort: "high" }],
				),
			),
		).toEqual([[0, 3, 0]]);
		// A routed and a shadow reviewer at one effort: a session the record names goes to its seat, and the rest is
		// split evenly and counted as split.
		const reviewers = seats.map(() => ({
			model: "gpt-6.2-sol",
			effort: "low",
		}));
		expect(
			costs(
				share(
					[
						{ ...spend("gpt-6.2-sol", "low", 8), seat: 0 },
						spend("gpt-6.2-sol", "low", 2),
					],
					reviewers,
				),
			),
		).toEqual([
			[0, 9, 1],
			[1, 1, 1],
		]);
		// A provider-qualified spelling of a seat's listed model goes to that seat.
		expect(
			costs(
				share(
					[spend("openai/gpt-6.2-astra", "high", 3, "iterating")],
					[
						{ model: "claude-opus-5-5", effort: "high" },
						{ model: "gpt-6.2-astra", effort: "high" },
					],
				),
			),
		).toEqual([[1, 3, 0]]);
	});

	test("gives an advisor's spend to the seat it advised, not to the PR's costliest seat", () => {
		// A Sonnet writer advised by Fable, and an Opus iterate that spent more: Fable's tokens bill under Fable,
		// which no seat runs, so without the advisor they would fall to the Opus seat as the costliest.
		const seats = [
			{
				model: "claude-sonnet-5-5",
				effort: "high",
				advisor: "claude-fable-5-2",
			},
			{ model: "claude-opus-5-5", effort: "high", advisor: null },
		];
		expect(
			costs(
				share(
					[
						spend("claude-sonnet-5-5", "high", 1, "implementing"),
						spend("claude-fable-5-2", "high", 2, "implementing"),
						spend("claude-opus-5-5", "high", 5, "iterating"),
					],
					seats,
				),
			),
		).toEqual([
			[0, 3, 0],
			[1, 5, 0],
		]);
		// Opus spend fits both the writer Opus advises and an Opus iterate, so the session's role tells them apart.
		const opus = [
			{
				model: "claude-sonnet-5-5",
				effort: "high",
				advisor: "claude-opus-5-5",
			},
			{ model: "claude-opus-5-5", effort: "high" },
		];
		expect(
			costs(
				share(
					[
						spend("claude-opus-5-5", "high", 2, "implementing"),
						spend("claude-opus-5-5", "high", 3, "iterating"),
					],
					opus,
				),
			),
		).toEqual([
			[0, 2, 0],
			[1, 3, 0],
		]);
	});
});

/** Kixel Quest's posted review rows, as `/api/query` answers each of `postedSql`'s statements. */
interface Posted {
	runs: object[];
	rounds: object[];
	findings: object[];
}

/** A query target answering `postedSql`'s statements with `posted`'s rows, logging each SQL to `queries`. */
function postedQuery(posted: Posted, queries: string[] = []) {
	const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
		const sql = String(init?.body);
		queries.push(sql);
		const rows = sql.includes("FROM v_review_runs")
			? posted.runs
			: sql.includes("FROM v_review_rounds")
				? posted.rounds
				: sql.includes("FROM v_finding_outcomes")
					? posted.findings
					: null;
		if (rows === null)
			return new Response(`unexpected SQL: ${sql}`, { status: 400 });
		return new Response(
			rows
				.map(
					(row) => `${JSON.stringify(row)}
`,
				)
				.join(""),
			{ status: 200 },
		);
	};
	return {
		env: { QUEST_QUERY_TOKEN: "read", QUEST_INGEST_URL: "https://kixel.test" },
		fetch: fetch as typeof globalThis.fetch,
	};
}

describe("usage", () => {
	const RISK = [
		"- Risk: high, `It rewrites the wire format.`",
		`- Classified: medium by Claude Code, claude-haiku-5-5, low effort, session \`${OWNED}\``,
	].join("\n");
	const json = (value: unknown) =>
		new Response(JSON.stringify(value), { status: 200 });
	const pr = (
		number: number,
		branch: string,
		body: string,
		created: string,
		extra: object = {},
	) => ({
		number,
		html_url: `https://github.com/acme/proj/pull/${number}`,
		title: `PR ${number}`,
		state: "closed",
		merged_at: "2026-11-07T00:00:00Z",
		draft: false,
		created_at: created,
		closed_at: "2026-11-07T00:00:00Z",
		updated_at: "2026-11-07T00:00:00Z",
		head: { ref: branch, repo: { full_name: "acme/proj" } },
		base: { repo: { full_name: "acme/proj" } },
		body,
		...extra,
	});

	/** The fixture repository and its PRs and sessions, with `more` PRs and exported sessions besides. */
	function setup(
		more: {
			pulls?: ReturnType<typeof pr>[];
			sessions?: object[];
			edits?: Record<number, object[]>;
			posted?: Posted;
		} = {},
	) {
		const dir = tempDir();
		const root = join(dir, "repo");
		mkdirSync(root);
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync(
			"git",
			["remote", "add", "origin", "https://github.com/acme/proj.git"],
			{ cwd: root },
		);

		const sessions: Session[] = parse(
			exported(CLAUDE, "claude-opus-5-5", "high", 5, {
				branches: [
					{
						name: "t3/scratch",
						first: "2026-11-06T09:00:00Z",
						last: "2026-11-06T09:00:00Z",
					},
					{
						name: "quest/m0/a",
						first: "2026-11-06T10:05:00Z",
						last: "2026-11-06T10:06:00Z",
					},
				],
				start: "2026-11-06T09:00:00Z",
			}),
			// A session in a checkout of another repository, on a branch of the same name.
			exported(OTHER, "claude-opus-5-5", "high", 6, {
				cwd: join(OTHER_WORK, "sub"),
				repositories: ["git@github.com:other/repo.git"],
			}),
			// The reviewer, named by #10's record; an iterate on #10, with a cheaper copy on another host; one on
			// another repository's branch of the same name.
			exported(THREAD, "gpt-6.2-sol", "high", 1, {
				start: "2026-11-06T12:00:00Z",
			}),
			exported(ITERATE, "gpt-6.2-sol", "high", 2, {
				start: "2026-11-06T13:00:00Z",
			}),
			exported(ITERATE, "gpt-6.2-sol", "high", 1, {
				start: "2026-11-06T13:00:00Z",
				host: "box",
				repositories: null,
			}),
			exported(
				"22222222-2222-2222-2222-222222222222",
				"gpt-6.2-sol",
				"high",
				3,
				{
					cwd: OTHER_WORK,
					repositories: ["https://github.com/other/repo.git"],
					start: "2026-11-06T13:00:00Z",
				},
			),
			// Two sessions in checkouts since deleted: one in the directory the Codex sessions name, and one in a
			// clone nested below it, which may be another repository's and so is not charged to this one. The
			// nested one had lines token-max could not read, so its cost is a lower bound.
			exported(OWNED, "claude-opus-5-5", "unknown", 7, {
				repositories: null,
				start: "2026-11-06T14:00:00Z",
			}),
			{
				...exported(GONE, "claude-opus-5-5", "high", 8, {
					cwd: join(WORK, "nested"),
					repositories: null,
					start: "2026-11-06T14:00:00Z",
					complete: false,
					skippedLines: 2,
				}),
				models: [
					{
						...exported(GONE, "claude-opus-5-5", "high", 8).models[0],
						complete: false,
					},
				],
			},
			// The implementer's sub-agent on a smaller model in a detached checkout, which takes its parent's PR and
			// role though it started after the PR opened, and the reviewer's sub-agent, which reviews with it.
			exported(HELPER, "claude-haiku-5-5", "low", 0.5, {
				parent: CLAUDE,
				branches: [
					{
						name: "HEAD",
						first: "2026-11-06T12:30:00Z",
						last: "2026-11-06T12:31:00Z",
					},
				],
				start: "2026-11-06T12:30:00Z",
			}),
			exported(CHECKER, "gpt-6.2-sol", "high", 0.25, {
				parent: THREAD,
				start: "2026-11-06T12:10:00Z",
			}),
			// Another host's session in a directory of the same path: this host's sessions there tell nothing of it.
			exported(REMOTE, "claude-opus-5-5", "high", 4, {
				host: "box",
				repositories: null,
			}),
			// A checkout with remotes for both the fork and its upstream, on a branch each has a PR from.
			exported(BOTH, "claude-opus-5-5", "high", 9, {
				cwd: "/both",
				repositories: [
					"https://github.com/fork/proj.git",
					"https://github.com/acme/proj.git",
				],
			}),
			...(more.sessions ?? []),
		);

		const body10 = [
			"Change.",
			"",
			"## Models",
			"",
			"- Size: L",
			"- Implementer: Claude Code, claude-opus-5-5, high effort",
			"- Implementer: Claude Code, claude-opus-5-5, high effort (iterate, L)",
			"- Implementer: Codex, gpt-6.2-sol, medium effort (iterate, S)",
			"- Implementer: Claude Code, Some Model",
			"",
			"## Review",
			"",
			"Rewritten by `quest review` after each round.",
			"",
			`- Head: ${"b".repeat(40)}`,
			`- Base: origin/main at ${"a".repeat(12)}`,
			// A reviewer raised the classifier's tier; the classifier's session counts as classifying.
			RISK,
			"",
			"- Reviewer: Codex, gpt-6.2-sol, high effort",
			`- Session: \`${THREAD}\`, round 2`,
			"- Score: 9/10, `Fine.`",
			"- Rounds: 2; first round 1 (high 1); findings 2 (high 1, low 1): fixed 1, refuted 1, open 0",
			"- Findings: none",
			"",
			// A harness quest review does not run, as a hand-written record may name, reads as any other.
			"- Reviewer: Other CLI, other-model-1, high effort",
			"- Session: `ses_1`, round 1",
			"- Score: 8/10, `Fine.`",
			"- Rounds: 1; findings 0: fixed 0, refuted 0, open 0",
			"- Findings: none",
			"",
			// A reviewer the latest run left out, such as one a new size pick replaced, has only its tally.
			"- Reviewer: Claude Code, claude-opus-5-5, high effort",
			"- Rounds: 1; findings 1 (medium 1): fixed 1, refuted 0, open 0",
			"",
			// The shadow, which measures an effort step and so stays out of the writer's accuracy, spelled as a gateway
			// names it, which the reviewer rows fold into its listed ID.
			"- Reviewer: Codex, openai/gpt-6.2-sol, medium effort, shadow",
			"- Rounds: 1; findings 3 (high 3): fixed 2, refuted 1, open 0",
		].join("\n");
		// #9's record and #10's tally the same branch, so the rollup counts the tally once, from #10. Only #10 has a tier.
		const unrated = body10
			.slice(body10.indexOf("## Review"))
			.replace(`${RISK}\n`, "");
		const body9 = `${unrated}\n\n## Models\n\n- Size: L\n- Implementer: Claude Code, claude-opus-5-5, high effort\n`;
		const fork13 = unrated.replaceAll(THREAD, "thread-fork");
		// #11 also names #2, older than the window and read on its own, which a customer found, and #99, which is no PR.
		const body11 =
			"Fix.\n\n## Caused by\n\n- [acme/proj#10](https://github.com/acme/proj/pull/10) - missed a case (found by reviewer Pullfrog)\n" +
			"* acme/proj#2 : dropped a header\n  (found by a customer; severity high; incident page 7)\n" +
			"- [acme/proj#99](https://github.com/acme/proj/pull/99) - mistyped\n";
		const body2 =
			"Old.\n\n## Models\n\n- Size: XS\n- Implementer: Codex, gpt-6.2-sol, low effort\n\n## Review\n\nRewritten by `quest review` after each round.\n\n- Risk: garbled\n";
		// A closed duplicate of #11's fix: it never landed, so it fixed nothing.
		// Newest updated first, as GitHub lists them, so the report stops at #8.
		const pulls = [
			...(more.pulls ?? []),
			pr(11, "fix/a", body11, "2026-11-06T20:00:00Z"),
			pr(10, "quest/m0/a", body10, "2026-11-06T10:00:00Z"),
			// The same branch's earlier claim, closed before any session reached the branch.
			pr(9, "quest/m0/a", body9, "2026-11-01T00:00:00Z", {
				merged_at: null,
				closed_at: "2026-11-02T00:00:00Z",
				updated_at: "2026-11-06T00:00:00Z",
			}),
			// A fork's PR whose head shares #10's branch name, opened earlier and still open: no session here is
			// shown to be its.
			// Its tally is the fork's own, so it counts beside #10's.
			pr(7, "quest/m0/a", body9, "2026-11-03T00:00:00Z", {
				state: "open",
				merged_at: null,
				closed_at: null,
				updated_at: "2026-11-06T00:00:00Z",
				head: { ref: "quest/m0/a", repo: { full_name: "fork/proj" } },
			}),
			// The fork's newer PR has no implementer to count its tally for, so #7 still counts the fork's.
			// Its own sessions, so it takes none of #10's.
			pr(13, "quest/m0/a", fork13, "2026-11-04T00:00:00Z", {
				state: "open",
				merged_at: null,
				closed_at: null,
				updated_at: "2026-11-06T00:00:00Z",
				head: { ref: "quest/m0/a", repo: { full_name: "fork/proj" } },
			}),
			// Two deleted forks' merged PRs from a branch of the same name: neither names its repository, so each
			// counts. Each merged with one finding open: #5's last round's all low, so merging settled it, and
			// #6's medium, so it stays open.
			...[
				[5, "low 1): fixed 1, refuted 0, open 1", "Low"],
				[6, "medium 1): fixed 1, refuted 0, open 1", "Medium"],
			].map(([number, counts, severity]) =>
				pr(
					number as number,
					"quest/m0/a",
					body9.replace(
						"low 1): fixed 1, refuted 1, open 0\n- Findings: none",
						`${counts}\n- Findings, open until the next round settles them:\n  - ${severity}, \`a:1\`: \`x\``,
					),
					"2026-11-02T00:00:00Z",
					{
						updated_at: "2026-11-06T00:00:00Z",
						head: { ref: "quest/m0/a", repo: null },
					},
				),
			),
			// Two open PRs from another branch, whose older record holds the later tally (3 Sol rounds against
			// 2), as when a round rewrote only its own PR's record: the older counts, not the stale newer one.
			...[
				[3, body9.replace("- Rounds: 2;", "- Rounds: 3;")],
				[4, body9],
			].map(([number, body]) =>
				pr(
					number as number,
					"quest/m0/b",
					body as string,
					"2026-11-02T00:00:00Z",
					{
						state: "open",
						merged_at: null,
						closed_at: null,
						updated_at: "2026-11-06T00:00:00Z",
					},
				),
			),
			pr(12, "fix/a-again", body11, "2026-11-06T21:00:00Z", {
				merged_at: null,
			}),
			pr(8, "old", "", "2026-10-01T00:00:00Z", {
				updated_at: "2026-10-01T00:00:00Z",
			}),
		];
		const requests: string[] = [];
		const queries: string[] = [];
		const connection = (nodes: object[]) => ({
			pageInfo: { hasNextPage: false, endCursor: null },
			nodes,
		});
		const editPage = (number: number, after: boolean) => {
			const edits =
				more.edits?.[number] ??
				(number === 10
					? [
							{
								editedAt: "2026-11-06T12:00:00Z",
								diff: "Body.\n\n## Waiting\n\n- Maintainer: pick one\n",
							},
							{ editedAt: "2026-11-06T10:00:00Z", diff: null },
						]
					: []);
			// #10 was handed back before `quest ready` dropped its `## Waiting` section.
			return !after && edits.length > 100
				? {
						pageInfo: { hasNextPage: true, endCursor: `edits-${number}` },
						nodes: edits.slice(0, 100),
					}
				: connection(after ? edits.slice(100) : edits);
		};
		// #10's final head got a bot's review with one thread, which the agent fixed.
		const activity = (number: number, after: boolean) => ({
			body: pulls.find((pull) => pull.number === number)?.body,
			lastEditedAt:
				more.edits?.[number]?.[0] && "editedAt" in more.edits[number][0]
					? more.edits[number][0].editedAt
					: null,
			headRefOid: "b".repeat(40),
			commits: connection([
				{
					commit: {
						oid: "b".repeat(40),
						committedDate: "2026-11-06T14:00:00Z",
					},
				},
			]),
			reviews: connection(
				number === 10
					? [
							{
								id: "r1",
								url: "https://github.com/acme/proj/pull/10#pullrequestreview-1",
								author: { __typename: "Bot", login: "rabbit" },
								body: "One finding.",
								submittedAt: "2026-11-06T15:00:00Z",
								commit: { oid: "b".repeat(40) },
							},
						]
					: [],
			),
			reviewThreads: connection(
				number === 10
					? [
							{
								isResolved: false,
								resolvedBy: null,
								id: "t1",
								// The answer is on the thread's second page of comments.
								comments: {
									pageInfo: { hasNextPage: true, endCursor: "c1" },
									nodes: [
										{
											author: { __typename: "Bot", login: "rabbit" },
											body: "Bug.",
											pullRequestReview: { id: "r1" },
										},
									],
								},
							},
						]
					: [],
			),
			comments: connection([]),
			userContentEdits: editPage(number, after),
		});
		const fetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			requests.push(url.pathname);
			if (url.pathname === "/graphql") {
				const { query, variables } = JSON.parse(String(init?.body)) as {
					query: string;
					variables: Record<string, unknown>;
				};
				if (variables.id === "t1" && variables.after === "c1")
					return json({
						data: {
							node: {
								comments: connection([
									{
										author: { __typename: "User", login: "acme" },
										body: "Fixed.",
										pullRequestReview: { id: "r2" },
									},
								]),
							},
						},
					});
				if (
					typeof variables.number === "number" &&
					typeof variables.userContentEdits === "string"
				)
					return json({
						data: {
							repository: { pullRequest: activity(variables.number, true) },
						},
					});
				const numbers = [...query.matchAll(/p(\d+): pullRequest/g)].map(
					(match) => Number(match[1]),
				);
				return json({
					data: {
						repository: Object.fromEntries(
							numbers.map((number) => [
								`p${number}`,
								activity(number, query.includes(`after: "edits-${number}"`)),
							]),
						),
					},
				});
			}
			if (url.pathname === "/repos/acme/proj")
				return json({
					id: 1001,
					owner: { login: "acme" },
					name: "proj",
					default_branch: "main",
					clone_url: "https://github.com/acme/proj.git",
					ssh_url: "git@github.com:acme/proj.git",
					fork: false,
				});
			// A transferred repository: GitHub redirects its former name to the current one.
			if (url.pathname === "/repos/old/proj")
				return json({ owner: { login: "Acme" }, name: "proj" });
			if (url.pathname === "/repos/acme/proj/pulls") return json(pulls);
			if (url.pathname === "/repos/acme/proj/contents/RISK.md")
				return json({
					content: Buffer.from(
						"# Risk\n\n## Low\n\n- `test/` - only tests\n",
					).toString("base64"),
				});
			const files = /^\/repos\/acme\/proj\/pulls\/(\d+)\/files$/.exec(
				url.pathname,
			);
			if (files) {
				const number = Number(files[1]);
				// GitHub lists at most 3000 files, so a list that long may be cut short.
				if (number === 11) {
					const page = Number(url.searchParams.get("page") ?? 1);
					const next = new URL(url);
					next.searchParams.set("page", String(page + 1));
					return new Response(
						JSON.stringify(
							Array.from({ length: 100 }, (_, i) => ({
								filename: `src/${page}/${i}.ts`,
							})),
						),
						{
							headers: {
								"content-type": "application/json",
								...(page < 30 ? { link: `<${next}>; rel="next"` } : {}),
							},
						},
					);
				}
				return json(
					number === 10
						? [
								{
									filename: "test/new.test.ts",
									previous_filename: "test/old.test.ts",
								},
							]
						: [{ filename: "src/a.ts" }],
				);
			}
			if (url.pathname === "/repos/acme/proj/collaborators/writer/permission")
				return json({ permission: "write" });
			if (url.pathname === "/repos/acme/proj/collaborators/reader/permission")
				return json({ permission: "read" });
			if (url.pathname === "/repos/acme/proj/pulls/98")
				return new Response("forbidden", { status: 403 });
			if (url.pathname === "/repos/acme/proj/pulls/2")
				return json(
					pr(2, "old/b", body2, "2026-10-19T00:00:00Z", {
						merged_at: "2026-10-20T00:00:00Z",
						closed_at: "2026-10-20T00:00:00Z",
						updated_at: "2026-10-20T00:00:00Z",
					}),
				);
			return new Response("not found", { status: 404 });
		};
		const calls: [Date, string[]][] = [];
		const deps = (exported: Session[] | null, waits: LoggedWait[] = []) => ({
			github: () => ({
				fetch: fetch as typeof globalThis.fetch,
				now: Date.now,
				sleep: async () => {},
				token: "t",
				quota: "wait" as const,
				warn: () => {},
			}),
			forge: () => Promise.reject(new Error("usage reads no forge")),
			warn: () => {},
			sessions: (since: Date, ssh: string[]) => {
				calls.push([since, ssh]);
				return exported;
			},
			waits: () => waits,
			calls: () => [],
			query: postedQuery(
				more.posted ?? { runs: [], rounds: [], findings: [] },
				queries,
			),
		});
		return { root, deps, sessions, calls, requests, queries };
	}

	test("counts sessions that recorded a transferred repository's former name under its current one", async () => {
		const FORMER = "55555555-5555-5555-5555-555555555555";
		const BORROWED = "66666666-6666-6666-6666-666666666666";
		const cwd = removed();
		const { root, deps, sessions, requests } = setup({
			sessions: [
				// Two Codex sessions naming the same former name, and a Claude one with no repository in their directory.
				exported(FORMER, "gpt-6.2-sol", "high", 1, {
					cwd,
					repositories: [
						"https://github.com/old/proj.git",
						"https://github.com/acme/proj.git",
					],
				}),
				exported(
					"77777777-7777-7777-7777-777777777777",
					"gpt-6.2-sol",
					"high",
					1,
					{
						cwd,
						repositories: ["https://github.com/old/proj.git"],
					},
				),
				exported(BORROWED, "claude-opus-5-5", "high", 2, {
					cwd,
					repositories: null,
				}),
			],
		});
		const report = await usage(root, { since: "2026-11-05" }, deps(sessions));
		const ten = report.pulls.find((p) => p.number === 10)!;
		const on = ten.sessions.map((s) => s.session);
		expect(on).toEqual(expect.arrayContaining([FORMER, BORROWED]));
		expect(requests.filter((path) => path === "/repos/old/proj")).toHaveLength(
			1,
		);
		// A name GitHub does not serve stays as recorded, so another repository's branch of the same name is still no match.
		expect(on).not.toContain(OTHER);
	});

	test("counts a session whose checkout is gone toward the repository and PR it started on", async () => {
		const STARTED = "88888888-8888-8888-8888-888888888888";
		const REUSED = "99999999-9999-9999-9999-999999999999";
		const BEFORE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
		const RECORDED = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
		const branches = [
			{
				name: "quest/m0/a",
				first: "2026-11-06T10:30:00Z",
				last: "2026-11-06T10:40:00Z",
			},
		];
		const { root, deps, sessions } = setup({
			sessions: [
				// Deleted checkouts token-max resolves nothing for, each in a folder of its own.
				exported(STARTED, "claude-opus-5-5", "high", 1, {
					cwd: removed(),
					repositories: null,
					branches,
				}),
				exported(BEFORE, "claude-opus-5-5", "high", 1, {
					cwd: removed(),
					repositories: null,
					branches,
				}),
				// Its folder now holds a checkout of another repository, which token-max resolves.
				exported(REUSED, "claude-opus-5-5", "high", 1, {
					cwd: removed(),
					repositories: ["https://github.com/other/repo.git"],
					branches,
				}),
				// A Codex log recorded its repository at its start, which stands over a start this host kept.
				exported(RECORDED, "gpt-6.2-sol", "high", 1, {
					cwd: removed(),
					repositories: ["https://github.com/acme/proj.git"],
					repositoriesSource: "recorded",
					branches,
				}),
			],
		});
		const started = (_harness: string, session: string) =>
			[STARTED, REUSED].includes(session)
				? {
						origin: "acme/proj",
						repositories: ["acme/proj"],
						branch: "t3/scratch",
					}
				: session === RECORDED
					? { origin: "other/repo", repositories: ["other/repo"], branch: null }
					: null;
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			{ ...deps(sessions), started: () => started },
		);
		const on = report.pulls
			.find((p) => p.number === 10)!
			.sessions.map((s) => s.session);
		expect(on).toEqual(expect.arrayContaining([STARTED, REUSED, RECORDED]));
		// One that started before Quest's hooks kept starts has no repository to count toward, as before.
		expect(on).not.toContain(BEFORE);
		// A survived checkout's sessions count as they did without starts kept.
		const without = await usage(root, { since: "2026-11-05" }, deps(sessions));
		const kept = (r: typeof report) =>
			r.pulls.map((p) => [
				p.number,
				p.sessions
					.map((s) => s.session)
					.filter((id) => ![STARTED, REUSED, RECORDED].includes(id!)),
			]);
		expect(kept(report)).toEqual(kept(without));
	});

	test("counts a Codex session toward the PR of a branch its kept start noted after it started", async () => {
		const MOVED = "cccccccc-cccc-cccc-cccc-cccccccccccc";
		const { root, deps, sessions } = setup({
			sessions: [
				// A Codex log records only the branch it started on.
				exported(MOVED, "gpt-6.2-sol", "high", 1, {
					repositories: ["https://github.com/acme/proj.git"],
					repositoriesSource: "recorded",
					branches: [
						{
							name: "t3code/start",
							first: "2026-11-06T10:00:00Z",
							last: "2026-11-06T10:00:00Z",
						},
					],
				}),
			],
		});
		const noted = {
			origin: "acme/proj",
			repositories: ["acme/proj"],
			branch: "t3code/start",
			branches: [
				{
					name: "quest/m0/a",
					first: Date.parse("2026-11-06T10:10:00Z"),
					last: Date.parse("2026-11-06T10:40:00Z"),
				},
			],
		};
		const on = async (started: typeof noted | null) =>
			(
				await usage(
					root,
					{ since: "2026-11-05" },
					{ ...deps(sessions), started: () => () => started },
				)
			).pulls
				.find((p) => p.number === 10)!
				.sessions.map((s) => s.session);
		expect(await on(noted)).toContain(MOVED);
		expect(await on({ ...noted, branches: [] })).not.toContain(MOVED);
	});

	test.skipIf(process.platform === "win32")(
		"counts a deleted checkout using the SSH host's session start",
		async () => {
			const recovered = "88888888-8888-8888-8888-888888888888";
			const fallback = "99999999-9999-9999-9999-999999999999";
			const before = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
			const copied = "12121212-1212-1212-1212-121212121212";
			const neighbor = "13131313-1313-1313-1313-131313131313";
			const copiedCheckout = removed();
			const { root, deps, sessions } = setup({
				sessions: [
					exported(recovered, "claude-opus-5-5", "high", 1, {
						cwd: removed(),
						repositories: null,
					}),
					exported(recovered, "claude-opus-5-5", "high", 2, {
						host: "box",
						cwd: removed(),
						repositories: null,
						branches: [],
					}),
					exported(fallback, "claude-opus-5-5", "high", 3, {
						host: "box",
						cwd: removed(),
					}),
					exported(before, "claude-opus-5-5", "high", 4, {
						host: "box",
						cwd: removed(),
						repositories: null,
					}),
					exported(copied, "claude-opus-5-5", "high", 5, {
						cwd: copiedCheckout,
						repositories: null,
					}),
					exported(copied, "claude-opus-5-5", "high", 5, {
						host: "box",
						cwd: removed(),
						repositories: null,
					}),
					exported(neighbor, "claude-opus-5-5", "high", 6, {
						cwd: copiedCheckout,
						repositories: null,
					}),
				],
			});
			const remote = join(tempDir(), "remote state");
			const local = tempDir();
			const transcript = join(remote, "session.jsonl");
			const branch = "quest/m0/a";
			// It moved onto the PR's branch after it started, as only its kept start noted.
			saveStarted({ XDG_STATE_HOME: remote }, "claude", recovered, {
				origin: "acme/proj",
				repositories: ["acme/proj"],
				branch: "t3/scratch",
				transcript,
			});
			expect(
				reachBranch(
					{ XDG_STATE_HOME: remote },
					"claude",
					recovered,
					branch,
					Date.parse("2026-11-06T10:30:00Z"),
				),
			).toBe(true);
			saveStarted({ XDG_STATE_HOME: remote }, "claude", copied, {
				origin: "acme/proj",
				repositories: ["acme/proj"],
				branch,
				transcript,
			});
			// The remote host routed its writer in arm B, which the report reads over the same SSH call.
			saveRouting({ XDG_STATE_HOME: remote }, "claude", recovered, {
				size: "M",
				picked: {
					harness: "claude",
					model: "claude-opus-5-5",
					effort: "medium",
				},
				arm: "B",
				cohort: "m-writer-effort",
				passed: [],
			});
			saveStarted({ XDG_STATE_HOME: local }, "claude", recovered, {
				origin: "other/repo",
				repositories: ["other/repo"],
				branch,
				transcript,
			});
			const bin = tempDir();
			writeFileSync(
				join(bin, "ssh"),
				`#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$2" = box ] || exit 1
shift 2
export XDG_STATE_HOME="$TEST_REMOTE_STATE"
printf "login banner\\n"
exec sh -c "$*"
`,
				{ mode: 0o755 },
			);
			stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
			stubEnv("XDG_STATE_HOME", local);
			stubEnv("TEST_REMOTE_STATE", remote);
			try {
				const github = deps(sessions);
				const report = await usage(
					root,
					{ since: "2026-11-05", ssh: ["box"], pr: 10 },
					{
						...usageDependencies(github),
						...github,
					},
				);
				expect(
					report.pulls[0]!.sessions.filter((s) => s.host === "box").map(
						(s) => s.session,
					),
				).toEqual([recovered, fallback]);
				expect(
					report.pulls[0]!.sessions.find((s) => s.session === copied)?.host,
				).toBeNull();
				expect(
					report.pulls[0]!.sessions.some((s) => s.session === neighbor),
				).toBe(false);
				expect(report.pulls[0]!.implementers).toContainEqual(
					expect.objectContaining({ arm: "B", cohort: "m-writer-effort" }),
				);
			} finally {
				unstubAllEnvs();
			}
		},
	);

	test("counts a session toward a PR headed from the fork its checkout's origin pushed to", async () => {
		const FORKED = "cccccccc-cccc-cccc-cccc-cccccccccccc";
		const UPSTREAM = "dddddddd-dddd-dddd-dddd-dddddddddddd";
		const MIRRORED = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
		const HELPER = "ffffffff-ffff-ffff-ffff-ffffffffffff";
		const on = (name: string) => [
			{ name, first: "2026-11-06T10:30:00Z", last: "2026-11-06T10:40:00Z" },
		];
		// A Codex log records the upstream origin fetches from, not the fork it pushes to.
		const codex = (session: string, branch: string) =>
			exported(session, "gpt-6.2-sol", "high", 1, {
				cwd: removed(),
				repositories: ["https://github.com/acme/proj.git"],
				repositoriesSource: "recorded",
				branches: on(branch),
			});
		const { root, deps, sessions } = setup({
			pulls: [
				pr(20, "quest/m0/fork", "", "2026-11-06T09:00:00Z", {
					head: { ref: "quest/m0/fork", repo: { full_name: "fork/proj" } },
				}),
			],
			sessions: [
				codex(FORKED, "quest/m0/fork"),
				// A helper on a scratch branch of its own inherits its parent's fork PR.
				{ ...codex(HELPER, "t3/scratch"), parent: FORKED },
				// On a branch both the upstream and the fork head a PR from: the upstream's, which its log records, wins.
				codex(UPSTREAM, "quest/m0/a"),
				// Its origin fetched from a mirror off GitHub, so token-max resolves nothing and only its start names the fork.
				exported(MIRRORED, "claude-opus-5-5", "high", 1, {
					cwd: removed(),
					repositories: null,
					branches: on("quest/m0/fork"),
				}),
			],
		});
		const started = (_harness: string, session: string) =>
			[FORKED, UPSTREAM, HELPER].includes(session)
				? {
						origin: "acme/proj",
						repositories: ["acme/proj", "fork/proj"],
						branch: null,
					}
				: session === MIRRORED
					? { origin: null, repositories: ["fork/proj"], branch: null }
					: null;
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			{ ...deps(sessions), started: () => started },
		);
		const of = (number: number) =>
			report.pulls
				.find((p) => p.number === number)!
				.sessions.map((s) => s.session);
		expect(of(20)).toEqual(expect.arrayContaining([FORKED, MIRRORED, HELPER]));
		expect(of(10)).toContain(UPSTREAM);
	});

	test("lends a deleted folder only the repository its sessions fetched from", async () => {
		const FORKED = "cccccccc-cccc-cccc-cccc-cccccccccccc";
		const BORROWER = "dddddddd-dddd-dddd-dddd-dddddddddddd";
		const folder = removed();
		const on = (name: string) => [
			{ name, first: "2026-11-06T10:30:00Z", last: "2026-11-06T10:40:00Z" },
		];
		const { root, deps, sessions } = setup({
			pulls: [
				// The fork also heads a PR from #10's branch.
				pr(21, "quest/m0/a", "", "2026-11-06T09:00:00Z", {
					head: { ref: "quest/m0/a", repo: { full_name: "fork/proj" } },
				}),
			],
			sessions: [
				// A Codex log records the upstream origin fetches from; its start names the fork origin pushes to.
				exported(FORKED, "gpt-6.2-sol", "high", 1, {
					cwd: folder,
					repositories: ["https://github.com/acme/proj.git"],
					repositoriesSource: "recorded",
					branches: on("quest/m0/fork"),
				}),
				// No start or log of its own, so it borrows the folder's evidence.
				exported(BORROWER, "claude-opus-5-5", "high", 1, {
					cwd: folder,
					repositories: null,
					branches: on("quest/m0/a"),
				}),
			],
		});
		const started = (_harness: string, session: string) =>
			session === FORKED
				? {
						origin: "acme/proj",
						repositories: ["acme/proj", "fork/proj"],
						branch: null,
					}
				: null;
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			{ ...deps(sessions), started: () => started },
		);
		const of = (number: number) =>
			report.pulls
				.find((p) => p.number === number)
				?.sessions.map((s) => s.session);
		// It matches as on main, by the upstream alone, rather than going unmatched between the upstream and the fork.
		expect(of(10)).toContain(BORROWER);
		expect(of(21) ?? []).not.toContain(BORROWER);
	});

	test("judges each merged PR's escapes at the injected clock", async () => {
		const { root, deps } = setup();
		const base = deps(null);
		const now = Date.parse("2026-11-20T00:00:00Z");
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			{ ...base, github: () => ({ ...base.github(), now: () => now }) },
		);
		// #10 merged on 2026-11-07; #11 names it, but opened the day before, so it found no escape.
		expect(report.pulls.find((p) => p.number === 10)!.escaped).toEqual({
			7: false,
			28: null,
		});
		expect(usageLines(report).join("\n")).toContain(
			"  escaped: no within 7 days\n",
		);
	});

	test("counts each session with no ID apart in the spend rollup", async () => {
		const { root, deps, sessions } = setup();
		const known = sessions.find((s) => s.id === CLAUDE)!;
		// Same host and span, told apart by their transcripts.
		const anonymous = [1, 2].map((n) => ({
			...known,
			id: null,
			files: [`/t/${n}.jsonl`],
		}));
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			deps([...sessions, ...anonymous]),
		);
		const spent = known.models[0]!;
		const row = report.spend.find(
			(s) =>
				s.role === "implementing" &&
				s.model === spent.model &&
				s.effort === (spent.effort ?? "unknown"),
		)!;
		expect([row.sessions, row.cost]).toEqual([3, 3 * known.cost]);
	});

	test("rolls up the decisions each local session made in the window by rules, category, and asker", async () => {
		const { root, deps, sessions } = setup();
		const questions = [
			{
				question: "Which store?",
				header: "Store",
				options: [{ label: "R2 (Recommended)" }, { label: "D1" }],
			},
		];
		const ask = (id: string, at: string, answeredAt: string, pick: string) => [
			{
				type: "assistant",
				timestamp: at,
				message: {
					content: [
						{
							type: "tool_use",
							id,
							name: "AskUserQuestion",
							input: { questions },
						},
					],
				},
			},
			{
				type: "user",
				timestamp: answeredAt,
				cwd: "/w",
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
				},
				toolUseResult: { questions, answers: { "Which store?": pick } },
			},
		];
		const path = join(tempDir(), `${CLAUDE}.jsonl`);
		writeFileSync(
			path,
			[
				// Asked before the window, so left out of the report though it keeps its index.
				...ask("q0", "2026-11-01T10:00:00Z", "2026-11-01T10:01:00Z", "D1"),
				...ask(
					"q1",
					"2026-11-06T10:05:00Z",
					"2026-11-06T10:06:00Z",
					"R2 (Recommended)",
				),
				...ask("q2", "2026-11-06T10:07:00Z", "2026-11-06T10:10:00Z", "D1"),
				// It then wrote #10's body with an Agent: entry and posted it.
				{
					type: "assistant",
					timestamp: "2026-11-06T10:11:00Z",
					message: {
						content: [
							{
								type: "tool_use",
								id: "w1",
								name: "Write",
								input: {
									file_path: "/w/.tmp/pr.md",
									content: "Body.\n\n## Decisions\n\n- Agent: kept it small\n",
								},
							},
							{
								type: "tool_use",
								id: "p1",
								name: "Bash",
								input: { command: "gh pr edit 10 --body-file .tmp/pr.md" },
							},
						],
					},
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);
		const local = sessions.map((s) =>
			s.id === CLAUDE ? { ...s, files: [path] } : s,
		);
		const report = await usage(root, { since: "2026-11-05" }, deps(local));
		expect(report.decisions.filter((d) => d.category === "scope")).toEqual([
			{
				// No send kept the quest the session ran, so its rules are unknown here.
				rulesVersion: "unknown",
				category: "scope",
				role: "implementing",
				harness: "claude",
				model: "claude-opus-5-5",
				effort: "high",
				arm: null,
				cohort: null,
				asked: 2,
				unasked: 0,
				pulls: 1,
				answered: 2,
				agreed: 1,
				otherOption: 1,
				override: 0,
				agreement: wilson(1, 2),
				medianAnswerMs: 120_000,
				// #11 names #10 under `## Caused by`, but opened before #10 merged, so it found no escape; #10 counts once
				// for its two decisions.
				judged: 1,
				escaped: 0,
				escape: wilson(0, 1),
			},
		]);
		expect(
			report.decisions.map((d) => [d.category, d.asked, d.unasked, d.pulls]),
		).toEqual([
			["local-choice", 0, 1, 1],
			["scope", 2, 0, 1],
		]);
		// Across categories, the implementer surfaced 2 of its 3 decisions.
		expect(report.surfacing).toEqual([
			{
				rulesVersion: "unknown",
				role: "implementing",
				harness: "claude",
				model: "claude-opus-5-5",
				effort: "high",
				arm: null,
				cohort: null,
				asked: 2,
				unasked: 1,
				surfaced: wilson(2, 3),
			},
		]);
		const text = usageLines(report).join("\n");
		expect(text).toMatch(
			/unknown\s+scope\s+implementing\s+claude\s+claude-opus-5-5\s+high\s+-\s+2 asked, 0 unasked on 1 PRs; agreed 1\/2 \(9-91%\), 1 other option, 0 overridden; median answer 2m; escaped 0\/1 \(0-79%\)/,
		);
		expect(text).toMatch(
			/local-choice\s+implementing\s+claude\s+claude-opus-5-5\s+high\s+-\s+0 asked, 1 unasked on 1 PRs;/,
		);
		expect(text).toMatch(
			/unknown\s+implementing\s+claude\s+claude-opus-5-5\s+high\s+-\s+surfaced 2\/3 \(21-94%\)/,
		);
		// Narrowed, each decision counts on the PR it concerns.
		expect(
			(await usage(root, { since: "2026-11-05", pr: 10 }, deps(local)))
				.decisions,
		).toHaveLength(2);
		expect(
			(await usage(root, { since: "2026-11-05", pr: 11 }, deps(local)))
				.decisions,
		).toEqual([]);
	});

	test("reports a planning session's decisions before its PR opens, and the sessions it cannot read", async () => {
		const PLANNER = "55555555-5555-5555-5555-555555555555";
		const { root, deps, sessions } = setup({
			sessions: [
				exported(PLANNER, "claude-opus-5-5", "high", 1, {
					branches: [
						{
							name: "quest-plan/x",
							first: "2026-11-06T10:05:00Z",
							last: "2026-11-06T10:06:00Z",
						},
					],
				}),
			],
		});
		const questions = [
			{
				question: "Split it?",
				header: "Split",
				options: [{ label: "Yes (Recommended)" }],
			},
		];
		const planned = join(tempDir(), `${PLANNER}.jsonl`);
		writeFileSync(
			planned,
			[
				{
					type: "user",
					isMeta: true,
					timestamp: "2026-11-06T10:04:00Z",
					cwd: "/w",
					message: {
						role: "user",
						content: [
							{
								type: "text",
								text: "Base directory for this skill: /s/quest-plan",
							},
						],
					},
				},
				{
					type: "assistant",
					timestamp: "2026-11-06T10:05:00Z",
					message: {
						content: [
							{
								type: "tool_use",
								id: "q",
								name: "AskUserQuestion",
								input: { questions },
							},
						],
					},
				},
				{
					type: "user",
					timestamp: "2026-11-06T10:06:00Z",
					cwd: "/w",
					message: {
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "q", content: "ok" }],
					},
					toolUseResult: {
						questions,
						answers: { "Split it?": "Yes (Recommended)" },
					},
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);
		const broken = join(tempDir(), `${CLAUDE}.jsonl`);
		writeFileSync(broken, '{"type":"user","human"\n');
		const local = sessions.map((s) =>
			s.id === PLANNER
				? { ...s, files: [planned] }
				: s.id === CLAUDE
					? { ...s, files: [broken] }
					: s.id === ITERATE && s.host === null
						? { ...s, skippedLines: 3 }
						: s,
		);
		const report = await usage(root, { since: "2026-11-05" }, deps(local));
		expect(
			report.decisions.map((d) => [
				d.category,
				d.role,
				d.asked,
				d.pulls,
				d.agreed,
			]),
		).toEqual([["plan", "planning", 1, 0, 1]]);
		expect(report.unreadDecisions).toEqual(
			expect.arrayContaining([
				{
					harness: "claude",
					session: CLAUDE,
					error: expect.stringContaining("not JSON"),
				},
				{
					harness: "codex",
					session: ITERATE,
					error: "token-max could not read 3 of its lines",
				},
			]),
		);
		expect(usageLines(report).join("\n")).toContain(
			`Decisions unread: ${report.unreadDecisions.length} sessions' transcripts`,
		);
		// Narrowed to a PR, a session on no PR is not reported.
		const narrowed = await usage(
			root,
			{ since: "2026-11-05", pr: 10 },
			deps(local),
		);
		expect(narrowed.decisions).toEqual([]);
	});

	test("ties each session to its PR and role, and rolls up spend and accuracy", async () => {
		const { root, deps, sessions, calls } = setup();
		const report = await usage(
			root,
			{ since: "2026-11-05", ssh: ["box"] },
			deps(sessions),
		);
		expect(calls).toEqual([[new Date("2026-11-05T00:00:00"), ["box"]]]);
		expect(report.pulls.map((p) => p.number)).toEqual([
			11, 10, 9, 7, 13, 5, 6, 3, 4, 12,
		]);
		const ten = report.pulls.find((p) => p.number === 10)!;
		expect(
			ten.sessions.map((s) => [
				s.host,
				s.harness,
				s.session,
				s.role,
				s.models[0]!.effort,
			]),
		).toEqual([
			[null, "claude", CLAUDE, "implementing", "high"],
			[null, "codex", THREAD, "reviewing", "high"],
			[null, "codex", ITERATE, "iterating", "high"],
			[null, "claude", OWNED, "classifying", "unknown"],
			[null, "claude", HELPER, "implementing", "low"],
			[null, "codex", CHECKER, "reviewing", "high"],
		]);
		// #12 names #10 too, but closed without merging.
		expect(ten.fixedBy).toEqual([11]);
		expect(report.folded).toEqual({ copies: 1, hosts: ["box"] });
		expect(report.incomplete).toEqual([
			{ host: null, harness: "claude", session: GONE, skippedLines: 2 },
		]);
		expect(ten.implementers).toEqual([
			{
				harness: "Claude Code",
				model: "claude-opus-5-5",
				effort: "high",
				size: null,
				arm: null,
				cohort: null,
				advisor: null,
			},
			{
				harness: "Claude Code",
				model: "claude-opus-5-5",
				effort: "high",
				size: "L",
				arm: null,
				cohort: null,
				advisor: null,
			},
			{
				harness: "Codex",
				model: "gpt-6.2-sol",
				effort: "medium",
				size: "S",
				arm: null,
				cohort: null,
				advisor: null,
			},
		]);
		expect(ten.unread).toEqual(["Implementer: Claude Code, Some Model"]);
		expect(usageLines(report)).toContain(
			"  unread: Implementer: Claude Code, Some Model",
		);
		expect(report.pulls.find((p) => p.number === 9)!.sessions).toEqual([]);
		expect(report.pulls.find((p) => p.number === 7)!.sessions).toEqual([]);
		expect(report.unattributed).toEqual({
			sessions: 5,
			input: 50,
			cacheWrite: 100,
			cacheRead: 150,
			output: 200,
			cost: 30,
			complete: false,
		});
		expect(
			report.spend.map((s) => [s.size, s.role, s.harness, s.cost]),
		).toEqual([
			["L", "implementing", "claude", 0.5],
			["L", "implementing", "claude", 5],
			["L", "iterating", "codex", 2],
			["L", "reviewing", "codex", 1.25],
			["L", "classifying", "claude", 7],
		]);
		const tally = {
			rounds: 2,
			findings: { high: 1, medium: 1, low: 1 },
			fixed: 2,
			refuted: 1,
			settled: 0,
			open: 0,
		};
		// #10's, #7's, each deleted fork's, and #3's.
		const five = {
			rounds: 11,
			findings: { high: 5, medium: 6, low: 4 },
			fixed: 10,
			refuted: 3,
			settled: 1,
			open: 1,
		};
		const codex = (n: number) =>
			report.pulls.find((p) => p.number === n)!.review[0]!.tally;
		expect([codex(5), codex(6)].map((t) => [t!.settled, t!.open])).toEqual([
			[1, 0],
			[0, 1],
		]);
		expect(
			report.accuracy.map((a) => [
				a.size,
				a.model,
				a.pulls,
				a.reviewed,
				a.score,
				a.tally,
				a.fixes,
			]),
		).toEqual([
			["S", "gpt-6.2-sol", 1, 1, 17, tally, 1],
			["L", "claude-opus-5-5", 7, 5, 85, five, 1],
		]);
		// #10's writing spend: the iterate's Sol session to its own line though the efforts differ, and the Haiku
		// sub-agent, which no line names, to the PR's main writer; the risk classifier's session is not writing. Its
		// other reviewers record no first round, so no PR counts toward the writers' first rounds.
		// Only #10's earlier body hands it back, which counts for both of its writers.
		expect(
			report.pulls.filter((p) => p.handedBack).map((p) => p.number),
		).toEqual([10]);
		expect(report.accuracy.map((a) => a.handedBack)).toEqual([1, 1]);
		expect(
			report.accuracy.map((a) => [
				a.spent.pulls,
				a.spent.cost,
				a.firstRounds.pulls,
			]),
		).toEqual([
			[1, 2, 0],
			[1, 5.5, 0],
		]);
		// The routed Sol reviewer over #10, #5, #6, #3, and the unsized #13, each branch's latest record, at no level,
		// since a body's record names none, with its first rounds; its session and sub-agent price it on #10.
		const sol = report.reviewers.find(
			(r) =>
				r.level === null && r.model === "gpt-6.2-sol" && r.seat !== "shadow",
		)!;
		expect([
			sol.reviewed,
			sol.tally.rounds,
			sol.firstRounds,
			sol.spent.pulls,
			sol.spent.cost,
		]).toEqual([
			5,
			11,
			{ pulls: 5, findings: { high: 5, medium: 0, low: 0 } },
			1,
			1.25,
		]);
		expect(
			report.reviewers
				.filter((r) => r.level === null)
				.map((r) => [r.model, r.effort, r.seat === "shadow"]),
		).toEqual([
			["claude-opus-5-5", "high", false],
			["gpt-6.2-sol", "high", false],
			["gpt-6.2-sol", "medium", true],
			["other-model-1", "high", false],
		]);
		expect(ten.online).toEqual([
			{
				reviewer: "rabbit[bot]",
				finalHead: true,
				findings: 1,
				accepted: 1,
				declined: 0,
				unclassified: 0,
				unanswered: 0,
			},
		]);
		// #11, #10, #5, and #6 merged; #9 closed and #7 is open, so neither counts.
		expect(report.online).toEqual([
			{
				reviewer: "rabbit[bot]",
				merged: 4,
				reviewed: 1,
				finalHead: 1,
				findings: 1,
				accepted: 1,
				declined: 0,
				unclassified: 0,
				unanswered: 0,
			},
		]);
		const text = usageLines(report).join("\n");
		expect(text).toContain(
			"  review: Claude Code, claude-opus-5-5, high effort; not in the latest run; rounds 1, findings 1 (medium 1): fixed 1, refuted 0, open 0\n",
		);
		expect(text).toContain(
			"rounds 2.0, findings 3 (high 1, medium 1, low 1): fixed 2, refuted 1, open 0, first rounds 0: 0; 0 land fixes, 1 later fixes; ~$2.00 per merged PR over 1",
		);
		expect(text).toContain(
			"   -  Codex        gpt-6.2-sol      high            5 reviewed: rounds 2.2, findings 10 (high 5, medium 1, low 4): fixed 5, refuted 3, settled 1, open 1, first rounds 5: 5 (high 5); fixed 1.0 per PR; ~$1.25 per PR reviewed over 1\n     7-day escapes 0/3 (0%)\n",
		);
		// Spend split among seats nothing told apart is shown, so the text report does not hide it.
		sol.spent.split = 0.5;
		expect(usageLines(report).join("\n")).toContain(
			"~$1.25 per PR reviewed over 1, ~$0.50 of it split with other seats\n",
		);
		sol.spent.split = 0;
		expect(ten.review.map((r) => [r.effort, r.seat === "shadow"])).toEqual([
			["high", false],
			["high", false],
			["high", false],
			["medium", true],
		]);
		expect(text).toContain(
			"  review: Codex, openai/gpt-6.2-sol, medium effort, shadow; not in the latest run; rounds 1, findings 3 (high 3): fixed 2, refuted 1, open 0\n",
		);
		expect(text).toContain(
			"#10 L high merged: PR 10 (quest/m0/a)\n  risk: high, It rewrites the wire format.; raised from medium by a reviewer\n",
		);
		expect(text).toContain("#11 - - merged: PR 11 (fix/a)\n");
		// #11 breaks down by culprit, #2 read from GitHub; #12 never merged, and #99 is no PR.
		expect(report.unreadCauses).toEqual([99]);
		expect(text).toContain("Culprit PRs unread: #99.");
		expect(
			report.breakages.map((b) => [
				b.culprit?.number,
				b.fix,
				b.found,
				b.reviewer,
				b.at,
			]),
		).toEqual([
			[10, 11, "reviewer", "Pullfrog", "2026-11-06T20:00:00.000Z"],
			[2, 11, "customer", null, "2026-11-06T20:00:00.000Z"],
		]);
		expect(report.breakages.map((b) => [b.incident, b.severity])).toEqual([
			[null, null],
			["page 7", "high"],
		]);
		expect(report.breakages[1]!.culprit).toEqual({
			number: 2,
			merged: "2026-10-20T00:00:00.000Z",
			tier: null,
			size: "XS",
			writers: [{ harness: "Codex", model: "gpt-6.2-sol", effort: "low" }],
			reviewers: [],
		});
		expect(report.breakages[0]!.culprit).toMatchObject({
			tier: "high",
			size: "L",
		});
		expect(text).toContain(
			"Breakages, by the merged fix naming its culprit under ## Caused by:\n" +
				"   #10  tier high, severity unrecorded, L, written by claude-opus-5-5 high, gpt-6.2-sol medium, reviewed by gpt-6.2-sol high, other-model-1 high, claude-opus-5-5 high, gpt-6.2-sol medium; fixed by #11, found by reviewer Pullfrog, opened before it merged\n" +
				"   #2   tier unrecorded, severity high, XS, written by gpt-6.2-sol low, no local review; fixed by #11, closing incident page 7, found by customer, 17.8d after merge\n",
		);
		// #10 is the one PR with a tier, and a later PR fixed it; #11, #5, and #6 of the rest merged.
		expect(report.tiers).toEqual([
			{
				tier: "high",
				pulls: 1,
				merged: 1,
				raised: 1,
				overridden: 0,
				changed: 0,
				culprits: 1,
				person: 0,
			},
			{
				tier: null,
				pulls: 9,
				merged: 3,
				raised: 0,
				overridden: 0,
				changed: 0,
				culprits: 0,
				person: 0,
			},
		]);
		expect(text).toContain(
			"By risk tier:\n   high  1 PRs, 1 merged, 1 raised by a reviewer, 0 overridden, 1 later fixed; waited on a person 0s\n   -     9 PRs, 3 merged, 0 raised by a reviewer, 0 overridden, 0 later fixed; waited on a person 0s",
		);
		// #10 changed only tests, which the base's ## Low list covers, though its high tier kept it from landing without
		// a pick; #5 changed a path no low path names, and #11's list GitHub cut short.
		expect(report.low).toEqual([
			{ pattern: "quest/", merged: 0, low: 0, culprits: 0, person: 0 },
			{ pattern: "test/", merged: 1, low: 0, culprits: 1, person: 0 },
		]);
		expect(report.unreadPaths).toEqual([11]);
		expect(text).toContain(
			"By low path, over merged PRs it covers:\n" +
				"   quest/  0 merged, 0 low, 0 later fixed; waited on a person 0s\n" +
				"   test/   1 merged, 0 low, 1 later fixed; waited on a person 0s\n" +
				"  paths cut short, counted under none: #11\n",
		);
		expect(text).toContain(
			"findings 2 (high 1, low 1): fixed 1, refuted 0, settled 1, open 0\n",
		);
		expect(text).toContain(
			"online review: rabbit[bot], at the final head; 1 finding: 1 accepted, 0 declined, 0 unclassified, 0 unanswered",
		);
		expect(text).toContain(
			"rabbit[bot]  reviewed 1/4 (25%), final head 1 (25%), 1.0 findings per PR reviewed, 100% accepted;",
		);
		expect(text).toContain("fixed later by: #11\n");
		expect(text).toContain(
			"    implementing  local  claude  claude-opus-5-5   high     in 10, cache 20 written 30 read, out 40, ~$5.00\n",
		);
		expect(text).toContain(
			"Unattributed: 5 sessions on no PR here, any repository or agent: in 50, cache 100 written 150 read, out 200, ~$30.00 or more\n",
		);
		expect(text).toContain(
			"Folded 1 copy of sessions found on several hosts, keeping each one's costliest; left out from box\n",
		);
		expect(text).toContain(`  local  claude  ${GONE}  2 unreadable lines`);
		expect(text).not.toContain("SECRET");
		expect(JSON.stringify(report)).not.toContain("SECRET");
	});

	test("reads posted reviews over body records, for the window's PRs and the culprits its fixes name", async () => {
		const REVIEWER = "55555555-0000-4000-8000-000000000001";
		const THIRD = "55555555-0000-4000-8000-000000000002";
		const CLASSIFIER = "55555555-0000-4000-8000-000000000003";
		const branch = (name: string) => ({
			branches: [
				{ name, first: "2026-11-06T12:00:00Z", last: "2026-11-06T12:01:00Z" },
			],
			start: "2026-11-06T12:00:00Z",
		});
		const run = (number: number, fields: object = {}) => ({
			number,
			run: `codex:r${number}:1`,
			head: "c".repeat(40),
			level: null,
			tier: "high",
			classified: "medium",
			reason: "It moves money.",
			riskFile: null,
			classifier: null,
			classifierHarness: null,
			carried: 0,
			...fields,
		});
		const round = (
			number: number,
			harness: string,
			session: string,
			seat: string,
			fields: object = {},
		) => ({
			number,
			run: `codex:r${number}:1`,
			harness,
			session,
			round: 1,
			model: harness === "codex" ? "gpt-6.2-sol" : "claude-opus-5-5",
			effort: "high",
			seat,
			score: 7,
			...fields,
		});
		const finding = (
			number: number,
			harness: string,
			session: string,
			severity: string,
			outcome: string,
		) => ({
			number,
			harness,
			session,
			round: 1,
			severity,
			outcome,
			path: `src/${severity}.ts`,
			line: 1,
		});
		// A review run from a detached checkout reaches no branch, so only its posted run ties it to its PR.
		const detached = {
			branches: [
				{
					name: "HEAD",
					first: "2026-11-06T12:00:00Z",
					last: "2026-11-06T12:01:00Z",
				},
			],
			start: "2026-11-06T12:00:00Z",
		};
		const { root, deps, sessions, queries } = setup({
			// #40 has no body record; only Kixel Quest holds its review.
			pulls: [
				pr(
					40,
					"quest/m0/p",
					"Change.\n\n## Models\n\n- Size: XL\n",
					"2026-11-06T00:00:00Z",
				),
			],
			sessions: [
				exported(REVIEWER, "gpt-6.2-sol", "high", 1, branch("quest/m0/p")),
				exported(THIRD, "claude-opus-5-5", "high", 1, detached),
				exported(CLASSIFIER, "claude-haiku-5-5", "low", 1, detached),
			],
			posted: {
				runs: [
					run(40, {
						level: "XL",
						classifier: CLASSIFIER,
						classifierHarness: "claude",
						riskFile: "0123456789ab",
					}),
					// #10's posted run stands over its body's record.
					run(10, { tier: "low", classified: "low" }),
					// #2, a culprit older than the window, was reviewed after posts began.
					run(2, { tier: "medium", classified: "medium" }),
				],
				rounds: [
					round(40, "codex", REVIEWER, "pick"),
					round(40, "claude", THIRD, "third"),
					round(10, "codex", THREAD, "pick", { score: 10 }),
					round(2, "claude", "s2", "pick"),
				],
				findings: [
					finding(40, "codex", REVIEWER, "high", "fixed"),
					// A copy a later round replaced counts nowhere, a finding with no outcome stays open, and the
					// maintainer's acceptance settles one.
					finding(40, "codex", REVIEWER, "medium", "superseded"),
					finding(40, "codex", REVIEWER, "low", ""),
					finding(40, "claude", THIRD, "medium", "deferred"),
				],
			},
		});
		const report = await usage(root, { since: "2026-11-05" }, deps(sessions));
		const forty = report.pulls.find((p) => p.number === 40)!;
		expect(forty.risk).toMatchObject({
			tier: "high",
			classified: "medium",
			session: CLASSIFIER,
		});
		expect(forty.review).toEqual([
			{
				harness: "Codex",
				model: "gpt-6.2-sol",
				effort: "high",
				seat: "pick",
				sessions: [REVIEWER],
				round: 1,
				score: 7,
				tally: {
					rounds: 1,
					first: { high: 1, medium: 1, low: 1 },
					findings: { high: 1, medium: 0, low: 1 },
					fixed: 1,
					refuted: 0,
					settled: 0,
					open: 1,
				},
				open: { high: 0, medium: 0, low: 1 },
			},
			expect.objectContaining({
				harness: "Claude Code",
				seat: "third",
				tally: expect.objectContaining({
					findings: { high: 0, medium: 1, low: 0 },
					settled: 1,
					open: 0,
				}),
			}),
		]);
		// The posted runs name the reviewers and the classifier, which no body names, and pin those that reached no branch.
		const role = (id: string) =>
			forty.sessions.find((s) => s.session === id)?.role;
		expect([role(REVIEWER), role(THIRD), role(CLASSIFIER)]).toEqual([
			"reviewing",
			"reviewing",
			"classifying",
		]);
		// The third seat counts in the reviewer rollup.
		const third = report.reviewers.find(
			(r) => r.level === "XL" && r.seat === "third",
		)!;
		expect([third.reviewed, third.tally.rounds, third.tally.settled]).toEqual([
			1, 1, 1,
		]);
		// A posted run names only the tier after any override, so its change has no known source.
		const high = report.tiers.find((t) => t.tier === "high")!;
		expect([high.pulls, high.raised, high.overridden, high.changed]).toEqual([
			1, 0, 0, 1,
		]);
		expect(usageLines(report).join("\n")).toContain(
			"  risk: high, It moves money.; changed from medium by a reviewer or the maintainer\n",
		);
		const ten = report.pulls.find((p) => p.number === 10)!;
		expect([
			ten.posted,
			ten.risk?.tier,
			ten.review.map((r) => r.score),
		]).toEqual([true, "low", [10]]);
		expect(report.pulls.find((p) => p.number === 11)!.posted).toBe(false);
		// The out-of-window culprit's tier and reviewers come from its posted run, its body's garbled record aside.
		expect(
			report.breakages.find((b) => b.culprit?.number === 2)!.culprit,
		).toMatchObject({
			tier: "medium",
			reviewers: [
				{ harness: "Claude Code", model: "claude-opus-5-5", effort: "high" },
			],
		});
		// Its tier, predicted at review, reads beside the severity its fix's line says resulted.
		expect(usageLines(report).join("\n")).toMatch(
			/ {3}#2 {3}tier medium, severity high, XS, /,
		);
		expect(queries).toHaveLength(3);
		for (const sql of queries)
			expect(sql).toMatch(
				/\(id = 1001 OR unresolved = 'acme\/proj'\) AND number IN \([^)]*\b2\b/,
			);
		expect(usageLines(report).join("\n")).toContain(
			"  review: Claude Code, claude-opus-5-5, high effort, third; round 1, score 7/10; rounds 1, first round 1 (medium 1); findings 1 (medium 1): fixed 0, refuted 0, settled 1, open 0",
		);
	});

	test("reports each level's reviewers by the model and effort that ran them, an override's included", async () => {
		const SOL = "66666666-0000-4000-8000-000000000001";
		const OPUS = "66666666-0000-4000-8000-000000000002";
		const ASTRA = "66666666-0000-4000-8000-000000000003";
		const OPUS2 = "66666666-0000-4000-8000-000000000004";
		const branch = {
			branches: [
				{
					name: "quest/m0/q",
					first: "2026-11-06T12:00:00Z",
					last: "2026-11-06T12:01:00Z",
				},
			],
			start: "2026-11-06T12:00:00Z",
		};
		const run = (run: string, head: string, level: string) => ({
			number: 41,
			run,
			head: head.repeat(40),
			level,
			tier: "medium",
			classified: "medium",
			reason: "r",
			riskFile: null,
			classifier: null,
			classifierHarness: null,
			carried: 0,
		});
		const round = (
			run: string,
			session: string,
			round: number,
			model: string,
			effort: string,
			seat: string,
		) => ({
			number: 41,
			run,
			harness: model.startsWith("gpt") ? "codex" : "claude",
			session,
			round,
			model,
			effort,
			seat,
			score: 8,
		});
		const finding = (
			session: string,
			round: number,
			path: string,
			line: number,
			outcome: string,
		) => ({
			number: 41,
			harness: session === SOL || session === ASTRA ? "codex" : "claude",
			session,
			round,
			severity: "medium",
			outcome,
			path,
			line,
		});
		const fix =
			"Fix.\n\n## Caused by\n\n- [acme/proj#41](https://github.com/acme/proj/pull/41) - missed it\n\n## Models\n\n- Size: S\n";
		const { root, deps, sessions } = setup({
			pulls: [
				pr(
					41,
					"quest/m0/q",
					"Change.\n\n## Models\n\n- Size: M\n",
					"2026-11-06T00:00:00Z",
				),
				pr(42, "fix/q", fix, "2026-11-08T00:00:00Z", {
					merged_at: "2026-11-09T00:00:00Z",
					closed_at: "2026-11-09T00:00:00Z",
					updated_at: "2026-11-09T00:00:00Z",
				}),
			],
			sessions: [
				exported(SOL, "gpt-6.2-sol", "xhigh", 3, branch),
				exported(OPUS, "claude-opus-5-5", "medium", 2, branch),
				exported(ASTRA, "gpt-6.2-astra", "xhigh", 5, branch),
				exported(OPUS2, "claude-opus-5-5", "medium", 1, branch),
			],
			posted: {
				runs: [run("r1", "a", "M"), run("r2", "b", "M")],
				rounds: [
					round("r1", SOL, 1, "gpt-6.2-sol", "xhigh", "pick"),
					round("r1", OPUS, 1, "claude-opus-5-5", "medium", "second"),
					// `--model` put Astra in the pick's seat for the next round; it counts as itself.
					round("r2", ASTRA, 2, "gpt-6.2-astra", "xhigh", "pick"),
					round("r2", OPUS2, 2, "claude-opus-5-5", "medium", "second"),
				],
				findings: [
					// Both seats raised it, 2 lines apart: unique to neither.
					finding(SOL, 1, "src/a.ts", 10, "fixed"),
					finding(OPUS, 1, "src/a.ts", 12, "fixed"),
					// Only Sol raised it, and it was fixed.
					finding(SOL, 1, "src/b.ts", 5, "fixed"),
					// Only Opus raised it, but it was refuted.
					finding(OPUS, 1, "src/c.ts", 5, "refuted"),
					finding(ASTRA, 2, "src/d.ts", 1, "fixed"),
				],
			},
		});
		const report = await usage(root, { since: "2026-11-05" }, deps(sessions));
		const rows = report.reviewers
			.filter((r) => r.level === "M")
			.map((r) => [
				r.model,
				r.effort,
				r.seat,
				r.reviewed,
				r.firstRounds.findings.medium,
				r.tally.fixed,
				r.unique,
				[r.escaped, r.judged],
				r.spent.cost,
			]);
		expect(rows).toEqual([
			[
				"claude-opus-5-5",
				"medium",
				"second",
				1,
				2,
				1,
				{ pulls: 1, findings: 0 },
				[1, 1],
				3,
			],
			[
				"gpt-6.2-astra",
				"xhigh",
				"pick",
				1,
				0,
				1,
				{ pulls: 1, findings: 1 },
				[1, 1],
				5,
			],
			[
				"gpt-6.2-sol",
				"xhigh",
				"pick",
				1,
				2,
				2,
				{ pulls: 1, findings: 1 },
				[1, 1],
				3,
			],
		]);
		expect(usageLines(report).join("\n")).toContain(
			"fixed 2.0 per PR; unique 1 over 1 shared PRs; ~$3.00 per PR reviewed over 1\n     7-day escapes 1/1 (100%)\n",
		);
	});

	test("fails without a query token rather than leave posted reviews out", async () => {
		const { root, deps, sessions } = setup();
		const config = tempDir();
		const query = {
			...postedQuery({ runs: [], rounds: [], findings: [] }),
			env: { XDG_CONFIG_HOME: config },
		};
		await expect(
			usage(root, { since: "2026-11-05" }, { ...deps(sessions), query }),
		).rejects.toThrow("QUEST_QUERY_TOKEN is not set");
	});

	test("reports the part of a review record it cannot read on its PR and reads the rest", async () => {
		const record = (...lines: string[]) =>
			[
				"## Review",
				"",
				"Rewritten by `quest review` after each round.",
				"",
				...lines,
				"",
			].join("\n");
		const head = `- Head: ${"a".repeat(40)}`;
		const reviewer = "- Reviewer: Codex, gpt-6.2-sol, high effort";
		// #30's tier survives its garbled Rounds line, and #31's reviewer its garbled Risk line.
		const garbledRounds = record(head, RISK, reviewer, "- Rounds: garbled");
		const garbledRisk = record(
			head,
			"- Risk: garbled",
			reviewer,
			"- Rounds: 2; findings 1 (medium 1): fixed 1, refuted 0, open 0",
		);
		const { root, deps, sessions } = setup({
			pulls: [
				pr(30, "quest/m0/bad", garbledRounds, "2026-11-06T00:00:00Z", {
					updated_at: "2026-11-07T00:00:00Z",
				}),
				pr(31, "quest/m0/worse", garbledRisk, "2026-11-06T00:00:00Z", {
					updated_at: "2026-11-07T00:00:00Z",
				}),
			],
		});
		const report = await usage(root, { since: "2026-11-05" }, deps(sessions));
		const rounds = report.pulls.find((p) => p.number === 30)!;
		expect(rounds.review).toEqual([]);
		expect(rounds.risk?.tier).toBe("high");
		expect(rounds.unreadReview).toBe(
			"the ## Review record's Rounds line is malformed: garbled",
		);
		const risk = report.pulls.find((p) => p.number === 31)!;
		expect(risk.review.map((r) => r.model)).toEqual(["gpt-6.2-sol"]);
		expect(risk.risk).toBeNull();
		expect(risk.unreadReview).toBe(
			"the ## Review record's risk is malformed: garbled",
		);
		expect(report.pulls.find((p) => p.number === 10)!.unreadReview).toBeNull();
		expect(usageLines(report).join("\n")).toContain(
			"  unread review: the ## Review record's Rounds line is malformed: garbled",
		);
	});

	test("rolls up the writer A/B by size, cohort, and arm, keeping a PR a later writer continued off its arm", async () => {
		const advisedB = "arm B, cohort advisor-2026-11, advisor claude-opus-5-5";
		const modelSpend = {
			requests: 1,
			inputTokens: 10,
			cacheWriteTokens: 20,
			cacheReadTokens: 30,
			outputTokens: 40,
			complete: true,
		};
		const models = (...lines: string[]) =>
			[
				"## Models",
				"",
				...lines,
				"",
				"## Review",
				"",
				"Rewritten by `quest review` after each round.",
				"",
				"- Reviewer: Codex, gpt-6.2-sol, high effort",
				"- Score: 8/10, `Ok.`",
				"- Rounds: 2; findings 1 (medium 1): fixed 1, refuted 0, open 0",
				"",
			].join("\n");
		const armed = (number: number, branch: string, ...lines: string[]) =>
			pr(number, branch, models(...lines), "2026-11-06T00:00:00Z", {
				updated_at: "2026-11-06T00:00:00Z",
			});
		const { root, deps, sessions } = setup({
			pulls: [
				armed(
					20,
					"quest/m0/b1",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (arm B)",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (iterate, XS, arm B)",
				),
				armed(
					21,
					"quest/m0/b2",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (arm B)",
				),
				armed(
					22,
					"quest/m0/a1",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, medium effort (arm A)",
				),
				// A fallback to Sol names no arm, so it counts in none; an iterate naming the other arm leaves its PR in its first.
				armed(
					23,
					"quest/m0/off",
					"- Size: M",
					"- Implementer: Codex, gpt-6.2-sol, high effort",
				),
				armed(
					24,
					"quest/m0/mixed",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (arm B)",
					"- Implementer: Claude Code, claude-opus-5-5, medium effort (iterate, M, arm A)",
				),
				// An unsized PR has no cell to count in.
				armed(
					25,
					"quest/m0/unsized",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (arm B)",
				),
				// The advisor cohort's arms count apart from the legacy lines above, which name no cohort.
				armed(
					26,
					"quest/m0/adv",
					"- Size: M",
					`- Implementer: Claude Code, claude-sonnet-5-5, high effort (${advisedB})`,
					`- Implementer: Claude Code, claude-sonnet-5-5, high effort (iterate, M, ${advisedB})`,
				),
				armed(
					27,
					"quest/m0/adv-a",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, high effort (arm A, cohort advisor-2026-11)",
				),
				// An iterate without the advisor ran off its arm, which keeps the PR.
				armed(
					28,
					"quest/m0/unadvised",
					"- Size: M",
					`- Implementer: Claude Code, claude-sonnet-5-5, high effort (${advisedB})`,
					"- Implementer: Claude Code, claude-sonnet-5-5, high effort (iterate, M, arm B, cohort advisor-2026-11)",
				),
				// So did an iterate at another effort.
				armed(
					29,
					"quest/m0/effort",
					"- Size: M",
					`- Implementer: Claude Code, claude-sonnet-5-5, high effort (${advisedB})`,
					`- Implementer: Claude Code, claude-sonnet-5-5, medium effort (iterate, M, ${advisedB})`,
				),
				// An unknown first effort leaves the treatment unverified, so later efforts cannot leave it.
				armed(
					30,
					"quest/m0/efforts",
					"- Size: M",
					`- Implementer: Claude Code, claude-sonnet-5-5 (${advisedB})`,
					`- Implementer: Claude Code, claude-sonnet-5-5, high effort (iterate, M, ${advisedB})`,
					`- Implementer: Claude Code, claude-sonnet-5-5, medium effort (iterate, M, ${advisedB})`,
				),
				// An iterate that reported no effort stays in its first line's arm and effort.
				armed(
					31,
					"quest/m0/unverified",
					"- Size: M",
					"- Implementer: Claude Code, claude-opus-5-5, medium effort (arm A)",
					"- Implementer: Claude Code, claude-opus-5-5 (iterate, M, arm A)",
				),
			],
			sessions: [
				// The advised writer's session, whose advisor's tokens token-max reports under Opus.
				exported(
					"66666666-6666-6666-6666-666666666666",
					"claude-sonnet-5-5",
					"high",
					3,
					{
						branches: [
							{
								name: "quest/m0/adv",
								first: "2026-11-06T10:05:00Z",
								last: "2026-11-06T10:06:00Z",
							},
						],
						cwd: "/adv",
						models: [
							{
								...modelSpend,
								model: "claude-sonnet-5-5",
								effort: "high",
								costUsd: 1,
							},
							{
								...modelSpend,
								model: "claude-opus-5-5",
								effort: "high",
								costUsd: 2,
							},
						],
					},
				),
				exported(
					"33333333-3333-3333-3333-333333333333",
					"claude-opus-5-5",
					"high",
					3,
					{
						branches: [
							{
								name: "quest/m0/b1",
								first: "2026-11-06T10:05:00Z",
								last: "2026-11-06T10:06:00Z",
							},
						],
						cwd: "/b1",
					},
				),
				// A coordinator whose sub-agents worked on both arm-B PRs counts once there, at its whole cost.
				exported(
					"44444444-4444-4444-4444-444444444444",
					"claude-opus-5-5",
					"high",
					4,
					{
						branches: [],
						cwd: "/c",
					},
				),
				...["b1", "b2"].map((branch, i) =>
					exported(
						`5555555${i}-5555-5555-5555-555555555555`,
						"claude-opus-5-5",
						"high",
						1,
						{
							parent: "44444444-4444-4444-4444-444444444444",
							branches: [
								{
									name: `quest/m0/${branch}`,
									first: "2026-11-06T10:05:00Z",
									last: "2026-11-06T10:06:00Z",
								},
							],
							cwd: `/${branch}`,
						},
					),
				),
			],
		});
		const report = await usage(root, { since: "2026-11-05" }, deps(sessions));
		expect(
			report.arms.map((a) => [
				a.size,
				a.cohort,
				a.arm,
				a.model,
				a.effort,
				a.advisor,
				a.pulls,
				a.reviewed,
				a.tally.rounds,
				a.sessions,
				a.spend.cost,
				a.offArm,
			]),
		).toEqual([
			["M", null, "A", "claude-opus-5-5", "medium", null, 2, 2, 4, 0, 0, 0],
			["M", null, "B", "claude-opus-5-5", "high", null, 3, 3, 6, 4, 9, 1],
			[
				"M",
				"advisor-2026-11",
				"A",
				"claude-opus-5-5",
				"high",
				null,
				1,
				1,
				2,
				0,
				0,
				0,
			],
			// The advisor's spend counts in its arm's.
			[
				"M",
				"advisor-2026-11",
				"B",
				"claude-sonnet-5-5",
				"high",
				"claude-opus-5-5",
				3,
				3,
				6,
				1,
				3,
				2,
			],
			[
				"M",
				"advisor-2026-11",
				"B",
				"claude-sonnet-5-5",
				"unknown",
				"claude-opus-5-5",
				1,
				1,
				2,
				0,
				0,
				0,
			],
		]);
		// The advised writer's accuracy row is its own, with its advisor's spend in its cost.
		const advised = report.accuracy.filter((a) => a.advisor !== null);
		expect(
			advised.map((a) => [
				a.size,
				a.model,
				a.effort,
				a.advisor,
				a.pulls,
				a.spent.cost,
			]),
		).toEqual([
			["M", "claude-sonnet-5-5", "high", "claude-opus-5-5", 4, 3],
			["M", "claude-sonnet-5-5", "medium", "claude-opus-5-5", 2, 0],
			["M", "claude-sonnet-5-5", "unknown", "claude-opus-5-5", 1, 0],
		]);
		const twenty = report.pulls.find((p) => p.number === 20)!;
		expect(twenty.implementers.map((i) => i.arm)).toEqual(["B", "B"]);
		const text = usageLines(report).join("\n");
		expect(text).toContain(
			"  implementer: Claude Code, claude-opus-5-5, high effort (XS, arm B)\n",
		);
		expect(text).toContain(
			"  implementer: Claude Code, claude-sonnet-5-5, high effort (M, arm B, cohort advisor-2026-11, advisor claude-opus-5-5)\n",
		);
		expect(text).toContain("Writer A/B by size, cohort, and arm:\n");
		expect(text).toContain(
			"   M  advisor-2026-11  B  Claude Code  claude-sonnet-5-5  high, advisor claude-opus-5-5     3 PRs, 3 merged, 0 handed back, 3 reviewed: rounds 2.0, findings 3 (medium 3): fixed 3, refuted 0, open 0, first rounds 0: 0; 0 later fixes; 1 sessions, in 20, cache 40 written 60 read, out 80, ~$3.00\n" +
				"     7-day escapes 0/3 (0%), ~$3.00 per merged PR incl. fixes over 1/3 with spend; 2 continued off the arm\n",
		);
	});

	test("reads the M writer cohort's 7-day escapes and mean merged cost including fixes", async () => {
		const at = (day: number) =>
			`2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;
		const writer = (arm: "A" | "B") => ({
			harness: "Claude Code",
			model: "claude-opus-5-5",
			effort: arm === "A" ? "high" : "medium",
		});
		const armed = (number: number, arm: "A" | "B", day: number) => {
			const { harness, model, effort } = writer(arm);
			const note = `arm ${arm}, cohort m-writer-effort`;
			const body = [
				"## Models",
				"",
				"- Size: M",
				`- Implementer: ${harness}, ${model}, ${effort} effort (${note})`,
				`- Implementer: ${harness}, ${model}, ${effort} effort (iterate, XS, ${note})`,
				"",
				"## Review",
				"",
				"Rewritten by `quest review` after each round.",
				"",
				"- Reviewer: Codex, gpt-6.2-sol, high effort",
				"- Score: 8/10, `Ok.`",
				"- Rounds: 1; first round 1 (medium 1); findings 1 (medium 1): fixed 1, refuted 0, open 0",
			].join("\n");
			return pr(number, `quest/m0/arm-${number}`, body, at(6), {
				merged_at: at(day),
				closed_at: at(day),
			});
		};
		const cause = (...numbers: number[]) =>
			`## Caused by\n\n${numbers.map((n) => `- [acme/proj#${n}](https://github.com/acme/proj/pull/${n}) - regression\n`).join("")}`;
		const spent = (number: number, effort: string, cost: number, day = 6) =>
			exported(
				`00000000-aaaa-bbbb-cccc-0000000000${number}`,
				"claude-opus-5-5",
				effort,
				cost,
				{
					branches: [
						{ name: `quest/m0/arm-${number}`, first: at(day), last: at(day) },
					],
					start: at(day),
					end: at(day),
					cwd: `/arm-${number}`,
				},
			);
		const open = (login: string) => ({
			state: "open",
			merged_at: null,
			closed_at: null,
			user: { login, type: "User" },
			author_association: "MEMBER",
		});
		const { root, deps, sessions, requests } = setup({
			pulls: [
				armed(40, "A", 7),
				armed(41, "B", 7),
				armed(42, "B", 18),
				armed(43, "B", 7),
				// Share with #2 outside the window. #99 is a mistyped link and gets no share.
				pr(44, "quest/m0/arm-44", cause(43), at(13), {
					merged_at: at(16),
					closed_at: at(16),
					updated_at: at(17),
				}),
				// An open fix counts as an escape only when its author can push.
				pr(45, "fix/open", cause(41), at(12), open("writer")),
				// A later merged fix with no session coverage leaves #41's cost a lower bound.
				pr(46, "fix/unpriced", cause(41), at(15), {
					merged_at: at(16),
					closed_at: at(16),
				}),
				pr(47, "fix/untrusted", cause(43), at(12), open("reader")),
				pr(49, "quest/m0/arm-49", cause(40, 98), at(14), {
					merged_at: at(16),
					closed_at: at(16),
				}),
			],
			sessions: [
				spent(40, "high", 8),
				spent(41, "medium", 5),
				spent(42, "medium", 3),
				spent(44, "high", 6, 13),
				spent(49, "high", 4, 14),
			],
			edits: {
				44: [
					...Array.from({ length: 100 }, () => ({
						editedAt: at(17),
						diff: cause(43),
					})),
					{ editedAt: at(13), diff: cause(40, 2, 99) },
				],
			},
		});
		const base = deps(sessions);
		const atReadout = {
			...base,
			github: () => ({ ...base.github(), now: () => Date.parse(at(20)) }),
		};
		const options = { since: "2026-11-05" };
		const report = await usage(root, options, atReadout);
		expect(report.arms).toMatchObject([
			{
				arm: "A",
				cohort: "m-writer-effort",
				effort: "high",
				escaped: 1,
				judged: 1,
				firstRounds: { pulls: 1 },
				mergedSpend: { pulls: 1, cost: 11, complete: false },
			},
			{
				arm: "B",
				cohort: "m-writer-effort",
				effort: "medium",
				escaped: 1,
				judged: 2,
				firstRounds: { pulls: 3 },
				mergedSpend: { pulls: 2, cost: 8, complete: false },
			},
		]);
		const output = usageLines(report).join("\n");
		expect(output).toContain("7-day escapes 1/2 (50%)");
		expect(output).toContain(
			"~$4.00 or more per merged PR incl. fixes over 2/3 with spend",
		);
		requests.length = 0;
		const narrowed = await usage(root, { ...options, pr: 40 }, atReadout);
		expect(narrowed.pulls.map((pull) => pull.number)).toEqual([40]);
		expect(narrowed.arms).toEqual([report.arms[0]!]);
		expect(narrowed.unreadCauses).toContain(98);
		expect(requests.filter((path) => path.includes("/collaborators/"))).toEqual(
			[],
		);

		// A redacted fix opened inside #40's window: #40's escape is unknown and every earlier arm cost a lower bound.
		const hidden = setup({
			pulls: [
				armed(40, "A", 7),
				armed(41, "B", 7),
				pr(48, "fix/redacted", cause(41), at(9), {
					merged_at: at(19),
					closed_at: at(19),
					updated_at: at(20),
				}),
			],
			sessions: [spent(40, "high", 8), spent(41, "medium", 5)],
			edits: {
				48: [
					{ editedAt: at(20), diff: cause(41) },
					{ editedAt: at(9), deletedAt: at(20), diff: null },
				],
			},
		});
		const hiddenBase = hidden.deps(hidden.sessions);
		const redacted = await usage(hidden.root, options, {
			...hiddenBase,
			github: () => ({ ...hiddenBase.github(), now: () => Date.parse(at(20)) }),
		});
		expect(redacted.unreadFixes).toEqual([48]);
		expect(redacted.arms).toMatchObject([
			{
				arm: "A",
				escaped: 0,
				judged: 0,
				mergedSpend: { pulls: 1, cost: 8, complete: false },
			},
			{
				arm: "B",
				escaped: 0,
				judged: 0,
				mergedSpend: { pulls: 1, cost: 5, complete: false },
			},
		]);
	});

	test("reports a redacted merge-time revision as unavailable without using older or newer claims", async () => {
		const cause =
			"## Caused by\n\n- [acme/proj#10](https://github.com/acme/proj/pull/10) - regression\n";
		const editedAt = "2026-11-08T00:00:00Z";
		const { root, deps } = setup({
			pulls: [
				pr(42, "fix/redacted", cause, "2026-11-06T00:00:00Z", {
					updated_at: editedAt,
				}),
				pr(43, "fix/unedited", cause, "2026-11-06T00:00:00Z", {
					updated_at: editedAt,
				}),
				// Edited in the second it merged, so the edit may follow the merge.
				pr(44, "fix/tied", cause, "2026-11-06T00:00:00Z"),
			],
			edits: {
				42: [
					{ editedAt, diff: cause },
					{ editedAt: "2026-11-06T17:00:00Z", deletedAt: editedAt, diff: null },
					{ editedAt: "2026-11-06T00:00:00Z", diff: cause },
				],
				44: [{ editedAt: "2026-11-07T00:00:00Z", diff: cause }],
			},
		});
		const report = await usage(
			root,
			{ since: "2026-11-05", pr: 10 },
			deps(null),
		);
		expect(report.unreadFixes).toEqual([42, 44]);
		expect(report.pulls[0]?.fixedBy).toContain(43);
		expect(report.pulls[0]?.fixedBy).not.toContain(42);
		expect(report.breakages.some((item) => item.fix === 42)).toBe(false);
		expect(usageLines(report).join("\n")).toContain(
			"Merge-time attribution unavailable for #42, #44.",
		);
	});

	test("keeps a PR enrolled by its Implementer line in its arm through sessions known only by their routing", async () => {
		const at = (day: number) =>
			`2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;
		const id = (number: number) =>
			`00000000-aaaa-bbbb-cccc-0000000000${number}`;
		const line =
			"- Implementer: Claude Code, claude-opus-5-5, medium effort (arm B, cohort m-writer-effort)";
		const body = (...lines: string[]) =>
			["## Models", "", "- Size: M", ...lines, ""].join("\n");
		const spent = (number: number, effort = "medium", branch = number) =>
			exported(id(number), "claude-opus-5-5", effort, 1, {
				branches: [
					{ name: `quest/m0/arm-${branch}`, first: at(6), last: at(6) },
				],
				start: at(6),
				end: at(6),
				cwd: `/arm-${branch}`,
			});
		const routed = (effort: string, size: Size = "XS"): Routing => ({
			size,
			picked: { harness: "claude", model: "claude-opus-5-5", effort },
			arm: "B",
			cohort: "m-writer-effort",
			passed: [],
		});
		const { root, deps, sessions } = setup({
			pulls: [
				// Enrolled by its start's line; its iterate wrote no line.
				pr(50, "quest/m0/arm-50", body(line), at(6)),
				// Started after the cutover: routing alone enrolls it.
				pr(51, "quest/m0/arm-51", body(), at(6)),
				// An iterate routed at another effort keeps its PR in its arm, continued off it.
				pr(52, "quest/m0/arm-52", body(line), at(6)),
				// A coordinator's routed sub-agent enrolls it; a person's unrouted iterate continues off the arm.
				pr(54, "quest/m0/arm-54", body(), at(6)),
			],
			// 52's iterate spent most at high, whatever its routing picked.
			// 53 started 51 at M, before its XS iterate.
			// 54's coordinator wrote only through its sub-agent 58, whose unrouted helper 56 is no writer; 55 is a top
			// session on 54's branch that was never routed.
			sessions: [
				spent(50),
				spent(53, "medium", 51),
				spent(51),
				spent(52, "high"),
				exported(id(57), "claude-opus-5-5", "high", 1, {
					branches: [],
					start: at(6),
					end: at(6),
					cwd: "/c",
				}),
				{ ...spent(58, "medium", 54), parent: id(57) },
				{ ...spent(56, "low", 54), parent: id(58) },
				spent(55, "high", 54),
			],
		});
		const routing = new Map([
			[id(50), routed("medium")],
			[id(51), routed("medium")],
			[id(52), routed("medium")],
			[id(53), routed("medium", "M")],
			[id(58), routed("medium", "M")],
		]);
		const report = await usage(
			root,
			{ since: "2026-11-05" },
			{
				...deps(sessions),
				routing: (_harness: string, session: string) =>
					routing.get(session) ?? null,
			},
		);
		expect(
			report.arms.map((row) => [
				row.cohort,
				row.size,
				row.arm,
				row.effort,
				row.pulls,
				row.offArm,
			]),
		).toEqual([["m-writer-effort", "M", "B", "medium", 4, 2]]);
		expect(
			report.pulls
				.find((pull) => pull.number === 54)!
				.implementers.map((each) => [each.effort, each.arm]),
		).toEqual([
			["medium", "B"],
			["high", null],
		]);
		// A resized iterate on the start's arm, model, and effort counts in its own size.
		expect(
			report.pulls
				.find((pull) => pull.number === 51)!
				.implementers.map((each) => each.size),
		).toEqual(["M", "XS"]);
		expect(
			report.pulls.find((pull) => pull.number === 51)!.implementers[1],
		).toEqual({
			harness: "Claude Code",
			model: "claude-opus-5-5",
			effort: "medium",
			size: "XS",
			arm: "B",
			cohort: "m-writer-effort",
			advisor: null,
		});
	});

	test("a folded copy still names its directory's repository, and a session's gaps reach each model", async () => {
		const { root, deps } = setup();
		// On `box`, a deleted checkout's only repository evidence is a copy that folds into this host's costlier one.
		const sessions = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 2, {
				cwd: "/gone",
				branches: [],
			}),
			exported(THREAD, "gpt-6.2-sol", "high", 1, {
				cwd: "/gone",
				branches: [],
				host: "box",
			}),
			exported(OWNED, "claude-opus-5-5", "high", 7, {
				cwd: "/gone",
				host: "box",
				repositories: null,
				start: "2026-11-06T14:00:00Z",
				complete: false,
			}),
		);
		expect(sessions[2]!.models[0]!.complete).toBe(false);
		const report = await usage(
			root,
			{ since: "2026-11-05", pr: 10 },
			deps(sessions),
		);
		// The folded copy's session is unattributed, so a report narrowed to #10 leaves it out.
		expect(report.folded).toEqual({ copies: 0, hosts: [] });
		expect(
			(await usage(root, { since: "2026-11-05" }, deps(sessions))).folded,
		).toEqual({
			copies: 1,
			hosts: ["box"],
		});
		// #10's record names this session as its risk classifier.
		expect(
			report.pulls[0]!.sessions.map((s) => [s.host, s.session, s.role]),
		).toEqual([["box", OWNED, "classifying"]]);
		expect(usageLines(report).join("\n")).toContain("~$7.00 or more");
	});

	test("reports a forbidden culprit once across multiple incidents", async () => {
		const fix = pr(
			30,
			"fix/forbidden",
			"## Caused by\n\n- acme/proj#98 - first (incident one)\n- acme/proj#98 - second (incident two)",
			"2026-11-07T00:00:00Z",
		);
		const { root, deps, requests } = setup({ pulls: [fix] });
		const report = await usage(
			root,
			{ since: "2026-11-05", pr: 30 },
			deps(null),
		);
		expect(report.unreadCauses).toEqual([98]);
		expect(report.breakages).toEqual([]);
		expect(
			requests.filter((path) => path === "/repos/acme/proj/pulls/98"),
		).toEqual(["/repos/acme/proj/pulls/98"]);
	});

	test("narrows to one PR, and reports the records alone without token-max", async () => {
		const { root, deps, sessions, requests } = setup();
		const one = await usage(
			root,
			{ since: "2026-11-05", pr: 10 },
			deps(sessions),
		);
		expect(one.pulls.map((p) => p.number)).toEqual([10]);
		expect(one.pulls[0]!.fixedBy).toEqual([11]);
		// Only #10's breakage is kept, and #11's other culprits, #2 and #99, are never read.
		expect(one.breakages.map((b) => [b.culprit?.number, b.fix])).toEqual([
			[10, 11],
		]);
		expect(one.unreadCauses).toEqual([]);
		expect(requests.filter((path) => /\/pulls\/\d+$/.test(path))).toEqual([]);
		// Narrowed to the fix, every culprit it names is kept.
		const fix = await usage(
			root,
			{ since: "2026-11-05", pr: 11 },
			deps(sessions),
		);
		expect(fix.breakages.map((b) => b.culprit?.number)).toEqual([10, 2]);
		expect(fix.unreadCauses).toEqual([99]);
		expect(one.unattributed).toBeNull();
		// The unreadable lines were an unattributed session's, which a narrowed report leaves out.
		expect(one.incomplete).toEqual([]);
		// #9 shares #10's branch but closed before any session reached it, so narrowing to it hands it none.
		const nine = await usage(
			root,
			{ since: "2026-11-05", pr: 9 },
			deps(sessions),
		);
		expect(nine.pulls.map((p) => [p.number, p.sessions.length])).toEqual([
			[9, 0],
		]);
		const quest = await usage(
			root,
			{ since: "2026-11-05", quest: "quest/m0/a.md" },
			deps(null),
		);
		expect(quest.priced).toBe(false);
		expect(quest.pulls.map((p) => [p.number, p.sessions.length])).toEqual([
			[10, 0],
			[9, 0],
			[7, 0],
			[13, 0],
			[5, 0],
			[6, 0],
		]);
		expect(quest.pulls[0]!.review.map((r) => r.score)).toEqual([
			9,
			8,
			null,
			null,
		]);
	});

	test("marks an armed PR's merged spend as a lower bound when its writer harness has no writing session", async () => {
		const body = [
			"## Models",
			"",
			"- Size: L",
			"- Implementer: Antigravity, gemini-4-neon, high (arm B, cohort l-neon-writer)",
			"",
			"## Review",
			"",
			"Rewritten by `quest review` after each round.",
			"",
			"- Reviewer: Codex, gpt-6.2-sol, xhigh effort",
			"- Score: 9/10, `Ok.`",
			"- Rounds: 1; first round 0; findings 0: fixed 0, refuted 0, open 0",
		].join("\n");
		const merged = pr(50, "quest/m0/neon-arm", body, "2026-11-06T00:00:00Z", {
			merged_at: "2026-11-07T00:00:00Z",
			closed_at: "2026-11-07T00:00:00Z",
		});
		const review = exported(THREAD, "gpt-6.2-sol", "xhigh", 2, {
			review: true,
			branches: [
				{
					name: "quest/m0/neon-arm",
					first: "2026-11-06T12:00:00Z",
					last: "2026-11-06T12:05:00Z",
				},
			],
			start: "2026-11-06T12:00:00Z",
			end: "2026-11-06T12:05:00Z",
		});
		const { root, deps, sessions } = setup({
			pulls: [merged],
			sessions: [review],
		});
		const missingWriter = await usage(
			root,
			{ since: "2026-11-05" },
			deps(sessions),
		);
		expect(missingWriter.arms).toMatchObject([
			{
				cohort: "l-neon-writer",
				size: "L",
				arm: "B",
				harness: "Antigravity",
				model: "gemini-4-neon",
				mergedSpend: { pulls: 1, cost: 2, complete: false },
			},
		]);
		expect(usageLines(missingWriter).join("\n")).toContain(
			"~$2.00 or more per merged PR incl. fixes over 1/1",
		);

		// Once an agy writing session is recorded for that branch, the merged cost is complete.
		const dir = join(root, ".git", "quest", "agent-agy");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "conv-1.json"),
			JSON.stringify({
				session: "conv-1",
				cwd: root,
				start: Date.parse("2026-11-06T10:00:00Z"),
				branch: "quest/m0/neon-arm",
				untracked: {
					model: "gemini-4-neon",
					effort: "high",
					input: 1_000_000,
					cached: 0,
					output: 100_000,
					end: Date.parse("2026-11-06T11:00:00Z"),
				},
			}),
		);
		const withWriter = await usage(
			root,
			{ since: "2026-11-05" },
			deps(sessions),
		);
		expect(withWriter.arms[0]!.mergedSpend.complete).toBe(true);
		expect(withWriter.arms[0]!.mergedSpend.cost).toBeCloseTo(6.5, 5);
		expect(usageLines(withWriter).join("\n")).toContain(
			"~$6.50 per merged PR incl. fixes over 1/1",
		);
	});
});
