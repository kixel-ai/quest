import { REVIEW_MARK, reviewSection } from "@kixel-ai/quest-core/core";
import { expect, test } from "vitest";
import { localReviews, section } from "../../src/review";

test("the review section ends at the next top-level heading, as GitHub renders the body", () => {
	const body = "Summary.\n\n## Review\n\n- Risk: low, `x`\n\n## Waiting\n\nlater\n";
	const section = reviewSection(body);
	expect(body.slice(section?.start, section?.end)).toBe("\n\n- Risk: low, `x`\n\n");
	expect(reviewSection("Summary.\n")).toBeNull();
});

test("a heading inside a fence, a quote, or a table cell is text, and a table does not end the section early", () => {
	expect(reviewSection("```\n## Review\n```\n")).toBeNull();
	expect(reviewSection("> ## Review\n")).toBeNull();
	expect(reviewSection("| a |\n|---|\n| ## Review |\n")).toBeNull();
	const body = "## Review\n| a | b |\n|---|---|\n| x | y |\nReview\n---\n";
	expect(reviewSection(body)).toEqual({ start: 9, end: body.length });
});

test("a section is found by its exact title, and only a level-2 heading opens one", () => {
	const body = "## Merges on its own  \n\nitems\n\n# Next\n\n## Merges on its own later\n";
	expect(body.slice(section(body, "Merges on its own")?.start, section(body, "Merges on its own")?.end)).toBe(
		"\n\nitems\n\n",
	);
	expect(section("### Merges on its own\n\nx\n", "Merges on its own")).toBeNull();
	expect(section("Merges on its own\n---\n\nx\n", "Merges on its own")).toBeNull();
});

test("a review record's local reviewers carry their findings and fixes, the shadow marked, and a skipped one names none", () => {
	const body = [
		"Summary.",
		"",
		"## Review",
		"",
		"Rewritten by `quest review` after each round.",
		"",
		`- Head: ${"a".repeat(40)}`,
		"- Risk: high, `x`",
		"- Classified: medium by default",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, high effort",
		"- Session: `s1`, round 8",
		"- Score: 7/10, `` Fix the `x` case. ``",
		"- Rounds: 8; first round 1 (high 1); findings 2 (high 1, medium 1): fixed 2, refuted 0, open 0",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, medium effort, shadow",
		"- Score: 11/10, `out of range`",
		"- Rounds: 3; findings 4 (high 4): fixed 1, refuted 3, open 0",
		"",
		"- Reviewer: Claude Code, claude-opus-5-5, high effort",
		"",
		"## Models",
		"",
		"- Reviewer: not, a record",
	].join("\n");
	expect(localReviews(body)).toEqual([
		{
			seat: "Codex, gpt-6.1-sol, high effort",
			shadow: false,
			rounds: 8,
			findings: 2,
			fixed: 2,
			refuted: 0,
			score: 7,
			rationale: "Fix the `x` case.",
			session: "s1",
			round: 8,
			head: "a".repeat(40),
		},
		{
			seat: "Codex, gpt-6.1-sol, medium effort",
			shadow: true,
			rounds: 3,
			findings: 4,
			fixed: 1,
			refuted: 3,
			score: null,
			rationale: null,
		},
		{
			seat: "Claude Code, claude-opus-5-5, high effort",
			shadow: false,
			findings: 0,
			fixed: 0,
			refuted: 0,
			score: null,
			rationale: null,
		},
	]);
	expect(localReviews("## Review\n\nSkipped on abc: too trivial.\n\n- Reviewer: Codex, x, high effort\n")).toEqual([]);
	expect(localReviews("No record.\n")).toEqual([]);
});

test("a malformed or hostile score line leaves the score unread, in time linear in its length", () => {
	const scores = (line: string) =>
		localReviews(`## Review\n\n${REVIEW_MARK}\n\n- Reviewer: Codex, x, high effort\n${line}\n`).map((r) => r.score);
	expect(scores(`- Score: 5/10, ${"`".repeat(65536)}x`)).toEqual([null]);
	expect(scores("- Score: 5/10, ``")).toEqual([null]);
	expect(scores("- Score: 5/10, `unclosed")).toEqual([null]);
});
