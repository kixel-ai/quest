import { expect, test } from "bun:test";

import { parseFindings, parseRounds, parseRuns, postedReviews, postedSql } from "../packages/cli/src/posted-reviews";

const lines = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const run = (run: string, fields: object = {}) => ({
	number: 7,
	run,
	head: "a".repeat(40),
	tier: "medium",
	classified: "low",
	reason: "r",
	riskFile: null,
	overridden: null,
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
			lines({
				number: 7,
				harness: "codex",
				session: "s1",
				round: 1,
				severity: "high",
				outcome: "refuted",
				count: 2,
			}),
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
	expect(postedSql({ owner: "Acme", repo: "Proj" }, [3, 5]).runs).toContain(
		"repository = 'acme/proj' AND number IN (3, 5)",
	);
	expect(() => postedSql({ owner: "a'b", repo: "c" }, [1])).toThrow("is not a repository name");
	expect(() => postedSql({ owner: "a", repo: "c" }, [0])).toThrow("0 is not a PR number");
	expect(() => parseRuns(lines(run("r1", { tier: "dire" })))).toThrow('tier is "dire"');
	expect(() => parseRounds(lines(round("r1", "s", 1, { seat: "fourth" })))).toThrow('seat is "fourth"');
	expect(() => parseRounds(lines(round("r1", "s", 1, { score: "8" })))).toThrow("score is not a count");
	const finding = { number: 7, harness: "codex", session: "s", round: 1, severity: "high", outcome: "", count: 1 };
	expect(parseFindings(lines(finding))[0]!.outcome).toBeNull();
	expect(() => parseFindings(lines({ ...finding, outcome: "lost" }))).toThrow('outcome is "lost"');
	expect(() => parseFindings(lines({ ...finding, severity: undefined }))).toThrow("has no severity");
	expect(() => parseRuns(lines(run("r1", { classifier: "k" })))).toThrow("without its harness");
});

test("a run naming the tier before any override attributes a change; one posted before that leaves it unattributed", () => {
	const latest = (fields: object) => postedReviews(parseRuns(lines(run("r1", fields))), [], []).get(7)!;
	// The maintainer overrode a reviewer's raise to medium down to low.
	expect(latest({ tier: "low", overridden: "medium" })).toMatchObject({
		risk: { tier: "low", classified: "low", overridden: "medium" },
		unattributed: false,
	});
	// No override: the tier before it is the tier itself.
	expect(latest({ overridden: "medium" })).toMatchObject({ risk: { overridden: null }, unattributed: false });
	expect(latest({})).toMatchObject({ risk: { overridden: null }, unattributed: true });
	expect(() => latest({ overridden: "dire" })).toThrow('overridden tier is "dire"');
});
