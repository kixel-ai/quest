import { expect, test } from "vitest";
import { causedBy, refused } from "../../src/caused";

const body = (...lines: string[]) => `Fix.\n\n## Caused by\n\n${lines.join("\n")}\n\n## Validation\n\nRan.\n`;

test("a line names its culprit, finder, reviewer, incident, and line number", () => {
	const lines = causedBy(
		body(
			"- [acme/proj#12](https://github.com/acme/proj/pull/12) - dropped a row (found by reviewer Pullfrog; incident INC-4)",
			"- [moq-dev/quest#7](https://github.com/moq-dev/quest/pull/7) - wrong order (found by check)",
		),
	);
	expect(lines.map((l) => [l.repository, l.culprit, l.found, l.reviewer, l.incident, l.at])).toEqual([
		["acme/proj", 12, "reviewer", "Pullfrog", "INC-4", 5],
		["moq-dev/quest", 7, "check", null, null, 6],
	]);
	expect(refused(body("- [a/b#1](u) - x (found by reviewer Pullfrog)"))).toBeNull();
});

test("a culprit with no finder, or one outside the guide's list, is refused by line number, never quoted", () => {
	const bare = `- [a/b#1](https://github.com/a/b/pull/1) - ${"dropped a row ".repeat(10_000)}`;
	const said = refused(body(bare));
	expect(said).toContain("line 5 of its description names a culprit with no finder");
	expect(said?.length).toBeLessThan(500);
	expect(refused(body("- [a/b#1](u) - x (found by robot)"))).toContain("line 5");
	expect(refused(body("- [a/b#1](u) - ok (found by person)", "- [a/b#2](u) - x", "- [a/b#3](u) - y"))).toContain(
		"lines 6, 7",
	);
});

test("an article before the finder, punctuation after it, and a finder word earlier in the line are read", () => {
	for (const line of [
		"- [a/b#1](u) - x (found by the queue)",
		"- [a/b#1](u) - x (found by a customer)",
		"- [a/b#1](u) - x (found by check, during CI)",
		"- [a/b#1](u) - crash found by fuzzing on retry (found by check)",
	])
		expect(refused(body(line))).toBeNull();
	expect(causedBy(body("- [a/b#1](u) - a regression found by person X (found by canary)"))[0]?.found).toBe("canary");
});

test("a line not starting with its culprit explains why no PR caused the fix, and is never refused", () => {
	expect(
		refused(body("- No single PR caused this: the dependency changed upstream in tokio-rs/tokio#1234.")),
	).toBeNull();
	expect(refused(body("- No single PR: see [a/b#1](u)."))).toBeNull();
	expect(refused(body("- [a/b#1](u) put a shaper profile among the fixtures"))).toBeNull();
	expect(refused("Fix.\n\n## Validation\n\nRan.\n")).toBeNull();
	expect(refused("")).toBeNull();
});

test("a wrapped or lazily continued line is read whole, and an example in a code fence is no line", () => {
	expect(refused(body("- [a/b#1](u) - dropped a row\n  on a retry (found by queue)"))).toBeNull();
	expect(refused(body("- [a/b#1](u) - dropped a row\non a retry (found by queue)"))).toBeNull();
	expect(
		refused(body("1. [a/b#1](u) - dropped a row (found by queue)", "+ [a/b#2](u) - x (found by check)")),
	).toBeNull();
	expect(causedBy("## Caused by\n\n```\n- [a/b#1](u) - x\n```\n")).toEqual([]);
});

test("the finder is the group that ends the line, whole, and an indented second paragraph is part of its bullet", () => {
	expect(refused(body("- [a/b#1](u) - x (found by canary) on deploy"))).not.toBeNull();
	expect(refused(body("- [a/b#1](u) - x (found by check2)"))).not.toBeNull();
	expect(refused(body("- [a/b#1](u) - x (found by check)."))).toBeNull();
	expect(refused(body("- [a/b#1](u) - x\n\n  Reproduced in production (found by canary)"))).toBeNull();
	expect(refused(body("- [a/b#1](u) - x\n\nNot part of it (found by canary)"))).not.toBeNull();
});

test("a bare reviewer names no reviewer yet passes until the guide asks for one", () => {
	const [line] = causedBy(body("- [a/b#1](u) - x (found by reviewer)"));
	expect(line).toMatchObject({ found: "reviewer", reviewer: null });
});
