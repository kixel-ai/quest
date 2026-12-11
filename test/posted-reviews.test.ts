import { expect, test } from "bun:test";

import { parseFindings, parseRounds, parseRuns, postedReviews, postedSql } from "../packages/cli/src/posted-reviews";

const lines = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const run = (run: string, fields: object = {}) => ({
	number: 7,
	run,
	head: "a".repeat(40),
	level: "M",
	tier: "medium",
	classified: "low",
	reason: "r",
	riskFile: null,
	classifier: null,
	classifierHarness: null,
	carried: 0,
	...fields,
});
const round = (run: string, session: string, round: number, fields: object = {}) => ({
	number: 7,
	run,
	harness: "codex",
	session,
	round,
	model: "gpt-6.2-sol",
	effort: "high",
	seat: "pick",
	score: 8,
	...fields,
});
const finding = (session: string, round: number, fields: object = {}) => ({
	number: 7,
	harness: "codex",
	session,
	round,
	severity: "high",
	outcome: "fixed",
	path: "src/a.ts",
	line: 10,
	...fields,
});

test("a seat's round and score are null once the latest reviewed run leaves it out, a carried run aside", () => {
	const posted = postedReviews(
		parseRuns(
			lines(
				run("r1"),
				run("r2", { classifier: "k2", classifierHarness: "claude" }),
				run("r3", { carried: 1, classifier: "k3", classifierHarness: "claude" }),
			),
		),
		parseRounds(
			lines(
				round("r1", "s1", 1),
				round("r1", "c1", 1, { harness: "claude", model: "claude-opus-5-5", seat: "second" }),
				// The pick's later round, in a new session at another effort, names the seat's model and effort.
				round("r2", "s2", 2, { effort: "xhigh", score: 9 }),
			),
		),
		parseFindings(
			lines(finding("s1", 1, { outcome: "refuted" }), finding("s1", 1, { outcome: "refuted", line: 9 })),
		),
	).get(7)!;
	expect(posted.review.map((r) => [r.harness, r.seat, r.effort, r.sessions, r.round, r.score])).toEqual([
		["Codex", "pick", "xhigh", ["s1", "s2"], 2, 9],
		["Claude Code", "second", "high", ["c1"], null, null],
	]);
	expect(posted.review[0]!.tally).toEqual({
		rounds: 2,
		first: { high: 2, medium: 0, low: 0 },
		findings: { high: 2, medium: 0, low: 0 },
		fixed: 0,
		refuted: 2,
		settled: 0,
		open: 0,
	});
	// The latest run, carried or not, sets the risk; every run's classifier counts.
	expect(posted.risk).toMatchObject({ tier: "medium", classified: "low", session: "k3", riskFile: "none" });
	expect(posted.classifiers.map((each) => each.session)).toEqual(["k2", "k3"]);
	expect(posted.reviewers).toEqual([
		{ harness: "codex", session: "s1" },
		{ harness: "claude", session: "c1" },
		{ harness: "codex", session: "s2" },
	]);
});

test("the posted review query names only well-formed PRs, and its rows parse strictly", () => {
	expect(postedSql({ owner: "Acme", repo: "Proj", id: 9 }, [3, 5]).runs).toContain(
		"(id = 9 OR unresolved = 'acme/proj') AND number IN (3, 5)",
	);
	expect(() => postedSql({ owner: "a'b", repo: "c", id: 9 }, [1])).toThrow("is not a repository name");
	expect(() => postedSql({ owner: "a", repo: "c", id: 0 }, [1])).toThrow("0 is not a repository ID");
	expect(() => postedSql({ owner: "a", repo: "c", id: 9 }, [0])).toThrow("0 is not a PR number");
	expect(() => parseRuns(lines(run("r1", { tier: "dire" })))).toThrow('tier is "dire"');
	expect(() => parseRounds(lines(round("r1", "s", 1, { seat: "fourth" })))).toThrow('seat is "fourth"');
	expect(() => parseRounds(lines(round("r1", "s", 1, { score: "8" })))).toThrow("score is not a count");
	const open = finding("s", 1, { outcome: "", line: null });
	expect(parseFindings(lines(open))[0]).toMatchObject({ outcome: null, line: null });
	expect(() => parseFindings(lines({ ...open, outcome: "lost" }))).toThrow('outcome is "lost"');
	expect(() => parseFindings(lines({ ...open, severity: undefined }))).toThrow("has no severity");
	expect(() => parseFindings(lines({ ...open, path: undefined }))).toThrow("has no path");
	// A retired level reads as the one that replaced it, and one never named is null.
	expect(parseRuns(lines(run("r1", { level: "XXL" }), run("r2", { level: null }))).map((r) => r.level)).toEqual([
		"XL",
		null,
	]);
	expect(() => parseRuns(lines(run("r1", { level: "XXXL" })))).toThrow('level is "XXXL"');
	expect(() => parseRuns(lines(run("r1", { classifier: "k" })))).toThrow("without its harness");
});

test("cells split a seat by level, model, and effort, and count its fixed findings no other seat raised", () => {
	const head = (c: string) => c.repeat(40);
	const posted = postedReviews(
		parseRuns(
			lines(
				// An older release's run names no level; the floor then rose to L.
				run("r1", { level: null, head: head("a") }),
				run("r2", { level: "L", head: head("b") }),
				// Only the pick reviewed this head, so nothing it raised there is compared.
				run("r3", { level: "L", head: head("c") }),
			),
		),
		parseRounds(
			lines(
				round("r1", "s1", 1),
				round("r1", "c1", 1, {
					harness: "claude",
					model: "claude-opus-5-5",
					seat: "second",
					effort: "medium",
				}),
				// An override ran the pick's second round on another model; it is still the pick's.
				round("r2", "s2", 2, { model: "gpt-6.2-astra", effort: "xhigh" }),
				round("r2", "c2", 2, {
					harness: "claude",
					model: "claude-opus-5-5",
					seat: "second",
					effort: "high",
				}),
				round("r3", "s3", 3, { model: "gpt-6.2-astra", effort: "xhigh" }),
			),
		),
		parseFindings(
			lines(
				// The second seat raised one within 3 lines, so neither is unique to its seat.
				finding("s1", 1, { line: 10 }),
				finding("c1", 1, { harness: "claude", line: 13 }),
				// 4 lines from any other seat's: unique.
				finding("s1", 1, { line: 30 }),
				// Another file: unique, but a refuted or superseded one never is.
				finding("s1", 1, { path: "src/b.ts" }),
				finding("s1", 1, { path: "src/c.ts", outcome: "refuted" }),
				finding("s1", 1, { path: "src/d.ts", outcome: "superseded" }),
				// A finding naming no line matches any other seat's on its file.
				finding("s2", 2, { path: "src/e.ts", line: null }),
				finding("c2", 2, { harness: "claude", path: "src/e.ts", line: 99 }),
				// Unique once the second seat's finding on another head is the only other on its file.
				finding("c2", 2, { harness: "claude", path: "src/f.ts", line: 1 }),
				// On a head no other seat reviewed.
				finding("s3", 3, { path: "src/g.ts" }),
			),
		),
	).get(7)!;
	expect(posted.cells.map((c) => [c.level, c.harness, c.model, c.effort, c.seat, c.sessions, c.unique])).toEqual([
		[null, "Codex", "gpt-6.2-sol", "high", "pick", ["s1"], 2],
		["L", "Codex", "gpt-6.2-astra", "xhigh", "pick", ["s2", "s3"], 0],
		[null, "Claude Code", "claude-opus-5-5", "medium", "second", ["c1"], 0],
		["L", "Claude Code", "claude-opus-5-5", "high", "second", ["c2"], 1],
	]);
	// Only the cell holding the seat's first round counts first-round findings.
	expect(posted.cells.map((c) => [c.tally!.rounds, c.tally!.first?.high ?? null, c.tally!.fixed])).toEqual([
		[1, 5, 3],
		[2, null, 2],
		[1, 1, 1],
		[1, null, 2],
	]);
	// A cell that never shared a head has no unique count.
	const alone = postedReviews(
		parseRuns(lines(run("r1"))),
		parseRounds(lines(round("r1", "s1", 1))),
		parseFindings(lines(finding("s1", 1))),
	).get(7)!;
	expect(alone.cells.map((c) => c.unique)).toEqual([null]);
});
