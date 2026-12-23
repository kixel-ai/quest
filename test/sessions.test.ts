import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { parseReview, reviewSessions } from "../packages/cli/src/review/record";
import type { Round, Tally } from "../packages/cli/src/review/types";
import { implementer } from "../packages/cli/src/telemetry/models-record";
import { catalogDigest, catalogFile } from "../packages/cli/src/telemetry/prices";
import {
	fold,
	type Pull,
	parseSessions,
	pricingKey,
	runTokenMax,
	unheaded,
} from "../packages/cli/src/telemetry/sessions";
import { tempDir } from "./fixture";
import { reviewRecord } from "./review-body";
import { stubEnv, unstubAllEnvs } from "./stubs";

const THREAD = "01a1b8e8-8fca-7793-99d1-062f41f8a7b0";
const CLAUDE = "0d8d9084-40a0-48e2-921b-8ba0d67baa2f";
const OTHER = "961c731d-399c-46c5-81ef-069105f87cc4";

// Checkouts since deleted: directories the test created and removed, so no host path of the same name is read.
const removed = () => {
	const path = tempDir();
	rmSync(path, { recursive: true });
	return path;
};
const WORK = removed();

/** A session as `token-max sessions` prints it, on one model and effort. */
const exported = (session: string, model: string, effort: string, cost: number, extra: object = {}) => ({
	host: null,
	harness: model.startsWith("gpt") ? "codex" : "claude",
	session,
	parent: null,
	review: false,
	cwd: WORK,
	repositories: ["https://github.com/acme/proj.git"],
	repositoriesSource: "checkout",
	branches: [{ name: "quest/m0/a", first: "2026-11-06T10:05:00Z", last: "2026-11-06T10:06:00Z" }],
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
	deferredBytes: 0,
	files: [],
	...extra,
});

const parse = (...rows: object[]) => parseSessions(`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

describe.skipIf(process.platform === "win32")("runTokenMax", () => {
	// A fake token-max that records its arguments, or fails as v0.1.2 does on --session.
	const fake = (script: string) => {
		const bin = tempDir();
		writeFileSync(join(bin, "token-max"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		return () => readFileSync(join(bin, "args"), "utf8").trim().split("\n");
	};
	const since = new Date("2026-12-01T00:00:00.000Z");

	test("reads one session under its harness, and a window with no harness filter", () => {
		const args = fake(`printf '%s\\n' "$@" > "$(dirname "$0")/args"`);
		try {
			expect(runTokenMax(since, { harness: "agy", session: "s1" })).toEqual([]);
			expect(args()).toEqual([
				"sessions",
				"--prices-file",
				catalogFile(process.env),
				"--since",
				since.toISOString(),
				"--harness",
				"antigravity",
				"--session",
				"s1",
			]);
			// v0.1.2 keeps only the last of repeated --harness flags, so a window names none.
			expect(runTokenMax(since)).toEqual([]);
			expect(args()).toEqual(["sessions", "--prices-file", catalogFile(process.env), "--since", since.toISOString()]);
		} finally {
			unstubAllEnvs();
		}
	});

	test("keys pricing by token-max's version and the shipped catalog, and by neither without token-max", () => {
		fake("echo 0.9.0");
		try {
			expect(pricingKey()).toBe(`0.9.0 ${catalogDigest()}`);
			stubEnv("PATH", tempDir());
			expect(pricingKey()).toBeNull();
		} finally {
			unstubAllEnvs();
		}
	});

	test("fails loudly with an upgrade hint when token-max rejects --session", () => {
		fake(`echo '{"error":"unknown option --session"}' >&2; exit 2`);
		try {
			expect(() => runTokenMax(since, { harness: "claude", session: "s1" })).toThrow(
				`token-max sessions exited 2: {"error":"unknown option --session"}; if it rejects --session, install token-max 0.2.0 or newer with \`cargo install --locked token-max\``,
			);
		} finally {
			unstubAllEnvs();
		}
	});

	test("targets repeated harnesses and session roots with descendants", () => {
		const args = fake(`printf '%s\\n' "$@" > "$(dirname "$0")/args"`);
		try {
			runTokenMax(since, { roots: ["s1", "s2"] });
			expect(args()).toEqual([
				"sessions",
				"--prices-file",
				catalogFile(process.env),
				"--since",
				since.toISOString(),
				"--harness",
				"claude",
				"--harness",
				"codex",
				"--harness",
				"antigravity",
				"--session",
				"s1",
				"--session",
				"s2",
				"--descendants",
			]);
		} finally {
			unstubAllEnvs();
		}
	});
});

describe("parseSessions", () => {
	test("reads each session's host, ID, repositories, branches, and spend per model and effort", () => {
		const [session] = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 0.5, {
				host: "box",
				repositories: ["https://github.com/Acme/Proj.git", "https://gitlab.com/acme/proj.git"],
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
			deferredBytes: 0,
			files: [],
		});
		// A session token-max could not resolve a repository, model, or ID for keeps the gap as null.
		const [unknown] = parse({
			...exported(THREAD, "gpt-6.2-sol", "high", 1, { repositories: null, session: null }),
			models: [{ ...exported(THREAD, "x", "y", 1).models[0], model: null, effort: null }],
		});
		expect([unknown!.id, unknown!.repositories, unknown!.models[0]!.model]).toEqual([null, null, null]);
	});

	test("names token-max's Antigravity sessions agy, as quest's routing does, and leaves out harnesses quest does not count", () => {
		const rows = parse(
			exported(THREAD, "gpt-6.2-sol", "high", 1),
			{
				...exported("c1", "gemini-4-neon", "high", 1, { repositories: null, branches: [] }),
				harness: "antigravity",
			},
			{ ...exported(THREAD, "x", "high", 1), harness: "opencode" },
		);
		expect(rows.map((row) => [row.harness, row.id])).toEqual([
			["codex", THREAD],
			["agy", "c1"],
		]);
		expect(() => parse({ ...exported(THREAD, "x", "high", 1), harness: null })).toThrow(/a harness/);
	});

	test("reads each model's unpriced codes and the catalog revision, which older exporters omit", () => {
		const revision = "0123456789abcdef";
		const model = exported(THREAD, "x", "high", 1).models[0]!;
		const gaps = (unpricedCodes: unknown, catalogRevision: unknown = revision) =>
			parse({
				...exported(THREAD, "x", "high", 1, { catalogRevision, complete: false }),
				models: [
					{ ...model, complete: false, unpricedCodes },
					{ ...model, model: "y" },
				],
			});
		const [session] = gaps(["unknown_cache_lifetime", "missing_server_tool_coverage"]);
		expect(session!.catalogRevision).toBe(revision);
		expect(session!.models.map((m) => m.unpricedCodes)).toEqual([
			["unknown_cache_lifetime", "missing_server_tool_coverage"],
			undefined,
		]);
		// A token-max older than the fields omits both.
		const [older] = parse(exported(THREAD, "x", "high", 1));
		expect(older).not.toHaveProperty("catalogRevision");
		expect(older!.models[0]).not.toHaveProperty("unpricedCodes");
		// Anything a record upload would refuse fails here, before it holds back a whole upload.
		for (const bad of ["missing_usage", [false], ["Bad code"], ["missing_usage", "missing_usage"], null])
			expect(() => gaps(bad)).toThrow(/unpriced code/);
		for (const bad of ["unknown", "0123456789ABCDEF", null, 7])
			expect(() => gaps(["missing_usage"], bad)).toThrow(/catalog revision/);
	});

	test("fails on a session missing a field, and on a line that is not JSON", () => {
		const { skippedLines: _, ...missing } = exported(THREAD, "gpt-6.2-sol", "high", 1);
		expect(() => parse(missing)).toThrow(/skipped line count/);
		const { deferredBytes: __, ...older } = exported(THREAD, "gpt-6.2-sol", "high", 1);
		expect(() => parse(older)).toThrow(/deferred byte count/);
		expect(() => parse(exported(THREAD, "gpt-6.2-sol", "high", 1, { start: "soon" }))).toThrow(/a start/);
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
			exported(THREAD, "gpt-6.2-sol", "high", 1, { session: null, host: "box" }),
		);
		const { kept, dropped } = fold([here!, there!, alone!, anonymous!, again!]);
		expect(kept).toEqual([there, alone, anonymous, again]);
		expect(dropped).toEqual([here]);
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
		findings: [{ file: "src/a.ts", line: 4, severity: "medium", title: "Misses a case", body: "b" }],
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
	const at = {
		branch: round.branch,
		head: round.head,
		base: round.base,
		sized: { size: round.size, from: round.sizeFrom },
	};
	const tallies = [
		{ ...tally("codex", 3, { high: 1, medium: 1, low: 2 }, 2, 1), first: { high: 1, medium: 0, low: 1 } },
		{ ...tally("codex", 1, { high: 0, medium: 0, low: 0 }, 0, 0), seat: "second" as const },
		// A left-out reviewer still names its session, so the sender counts that session as reviewing.
		{ ...tally("claude", 2, { high: 2, medium: 0, low: 0 }, 1, 0), session: CLAUDE },
	];

	const SKIP = {
		harness: "claude" as const,
		model: "claude-opus-5-5",
		effort: "high",
		reason: "usage limit, resets 2026-11-18T03:00:00Z",
	};

	test("reads back each reviewer's round and tally quest review records, after the land fixer's lines", () => {
		const body = `Summary.\n\n## Review\n\nmechanical fix by codex, gpt-6.2-sol, medium effort: \`merged\` (head ${"d".repeat(40)})\n\n${reviewRecord({ ...at, rounds: [round, second], tallies, skipped: [SKIP] })}\n\n## Models\n\n- Size: L\n`;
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
		expect(reviewRecord({ ...at, rounds: clean, tallies, skipped: [] })).not.toContain("b".repeat(40));
		const settledAll = [tally("codex", 3, { high: 1, medium: 1, low: 2 }, 3, 1), tallies[1]!];
		expect(reviewRecord({ ...at, rounds: clean, tallies: settledAll, skipped: [] })).toContain(
			`- Head: ${"b".repeat(40)}\n`,
		);
		// The reviewer sessions read even from a record whose other lines this version cannot parse.
		const newer = body.replace(/^- Rounds: 3;/m, "- Rounds: 3; first round 1 (medium 1);");
		expect(() => parseReview(newer)).toThrow("Rounds line is malformed");
		expect(reviewSessions(newer)).toEqual([THREAD, "thread-2", CLAUDE]);
		// Findings the maintainer accepted read back as settled, with the head named in full.
		const accepted = reviewRecord({
			...at,
			rounds: [round, second],
			tallies,
			skipped: [],
			accepted: "Kept.",
		});
		expect(accepted).toContain(`- Head: ${"b".repeat(40)}\n`);
		expect(accepted).toContain("- Accepted by the maintainer: `Kept.`\n");
		expect(accepted).toContain("- Findings, accepted by the maintainer:\n");
		const [pick, , left] = parseReview(`## Review\n\n${accepted}\n`);
		expect(pick).toMatchObject({ tally: { settled: 1, open: 0 }, open: { high: 0, medium: 0, low: 0 } });
		expect(left).toMatchObject({ tally: { settled: 1, open: 0 } });
	});

	test("a record written before tallies has none, and a Rounds line that does not add up fails", () => {
		const record = reviewRecord({ ...at, rounds: [second], tallies: [tallies[1]!], skipped: [] });
		const older = `## Review\n\n${record.replace(/^- Rounds: .*\n/m, "")}\n`;
		expect(parseReview(older)[0]!.tally).toBeNull();
		// The settled count reads back.
		const settled = "1; findings 2 (low 2): fixed 1, refuted 0, settled 1, open 0";
		expect(
			parseReview(`## Review\n\n${record.replace(/^- Rounds: .*$/m, `- Rounds: ${settled}`)}\n`)[0]!.tally,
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
			expect(() => parseReview(`## Review\n\n${record.replace(/^- Rounds: .*$/m, `- Rounds: ${line}`)}\n`)).toThrow(
				/Rounds line/,
			);
	});

	test("a section no round wrote, or a fixer-only one, has no round", () => {
		expect(parseReview("## Review\n\nSkipped: pin bump.\n")).toEqual([]);
		// Text written by hand under the mark a round rewrote names no reviewer.
		expect(
			parseReview(
				"## Review\n\nRewritten by `quest review` after each round.\n\n- Head: 6c2ce3d381 (skipped review)\n- Skip: one reworded sentence.\n",
			),
		).toEqual([]);
		expect(parseReview("## Review\n\nmechanical fix by quest land watch: `merged main` (head x)\n")).toEqual([]);
	});

	test("an Implementer line's own size follows its effort", () => {
		expect(implementer("Implementer: Claude Code, claude-opus-5-5, low effort (iterate, XS)")).toEqual({
			harness: "Claude Code",
			model: "claude-opus-5-5",
			effort: "low",
			size: "XS",
			arm: null,
			cohort: null,
			advisor: null,
		});
		expect(implementer("Implementer: Codex, gpt-6.2-sol, unknown effort")).toEqual({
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
		const branches = [{ name: "quest/m0/fork", first: "2026-11-06T10:05:00Z", last: "2026-11-06T10:06:00Z" }];
		// A Codex log records the upstream origin fetches from; its start names the fork origin pushes to.
		const [session] = parse(exported(THREAD, "gpt-6.2-sol", "high", 1, { repositoriesSource: "recorded", branches }));
		const started = () => ({ origin: "acme/proj", repositories: ["acme/proj", "fork/proj"], branch: null });
		const fork: Pull = {
			number: 20,
			url: "https://github.com/acme/proj/pull/20",
			branch: "quest/m0/fork",
			repository: "fork/proj",
			state: "open",
			created: Date.parse("2026-11-06T09:00:00Z"),
			closed: null,
			body: "",
		};
		const waiting = (pulls: Pull[]) => unheaded([session!], [session!], pulls, undefined, started).get(session!);
		// Credited to the fork's PR, it still waits on the upstream, whose PR on the same branch would win.
		expect(waiting([fork])).toEqual([
			{ name: "quest/m0/fork", first: Date.parse("2026-11-06T10:05:00Z"), repositories: ["acme/proj"] },
		]);
		// Once the upstream's PR opens there, nothing ranks above it.
		expect(waiting([fork, { ...fork, number: 21, repository: "acme/proj" }])).toBeUndefined();
	});
});
