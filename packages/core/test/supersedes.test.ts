import { expect, test } from "bun:test";
import { supersededPulls } from "../src/supersedes";

const A = "a".repeat(40);
const B = "b".repeat(40);
const parse = (body: string) => supersededPulls(body, "Upstream/project", 9);

test("each Supersedes line names a pull request, with the head it pins", () => {
	expect(
		parse(
			[
				"Replaces the parked draft.",
				"Supersedes: #1",
				`Supersedes: #2 (head ${A.toUpperCase()})`,
				"",
				"- Supersedes: https://github.com/upstream/Project/pull/3",
				`- **Supersedes:** [the draft](https://github.com/upstream/project/pull/4) (head ${B})`,
			].join("\n"),
		),
	).toEqual([
		{ number: 1, head: null },
		{ number: 2, head: A },
		{ number: 3, head: null },
		{ number: 4, head: B },
	]);
});

test("a pull request named twice counts once, and never at two heads", () => {
	expect(parse(`Supersedes: #1\nSupersedes: #1 (head ${A})\nSupersedes: #1 (head ${A})`)).toEqual([
		{ number: 1, head: A },
	]);
	expect(parse(`Supersedes: #1 (head ${A})\nSupersedes: #1 (head ${B})\nSupersedes: #2`)).toEqual([
		{ number: 2, head: null },
	]);
});

test.each([
	["a fenced block", "```\nSupersedes: #1\n```"],
	["inline code", "`Supersedes: #1`"],
	["an HTML comment", "<!-- Supersedes: #1 -->"],
	["another repository", "Supersedes: https://github.com/upstream/other/pull/1"],
	["an issue URL", "Supersedes: https://github.com/upstream/project/issues/1"],
	["itself", "Supersedes: #9\nSupersedes: https://github.com/upstream/project/pull/9"],
	["prose around it", "This Supersedes: #1\n\nSupersedes: #1 in part"],
	["a malformed head, which must not drop its guard", "Supersedes: #1 (head abc123)"],
])("ignores %s", (_, body) => {
	expect(parse(body)).toEqual([]);
});
