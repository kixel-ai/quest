import { breakagesOf, causedBy, refused } from "@kixel-ai/quest-core/core";
import { expect, test } from "vitest";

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

test("an unnamed reviewer still parses, but queue validation asks for the reviewer's name", () => {
	for (const field of ["found by reviewer", "found by reviewer."]) {
		const description = body(`- [a/b#1](u) - x (${field})`);
		const [line] = causedBy(description);
		expect(line).toMatchObject({ found: "reviewer", reviewer: null });
		const said = refused(description);
		expect(said).toContain("line 5");
		expect(said).toContain('Add the name of the reviewer who found the bug after "found by reviewer"');
	}
});

test("a refusal names the lines missing a finder and the lines missing a reviewer", () => {
	const said = refused(
		body(
			"- [a/b#1](u) - x (found by a Reviewer; incident 1)",
			"- [a/b#2](u) - y (found by robot)",
			"- [a/b#3](u) - z (found by reviewer)",
		),
	);
	expect(said).toContain("line 6 of its description names a culprit with no finder");
	expect(said).toContain("lines 5, 7");
	expect(said).toContain('Add the name of the reviewer who found the bug after "found by reviewer"');
});

test("a line's severity, replaced fix, and incident are read in any order, a link's parentheses included", () => {
	const [first, second, third] = causedBy(
		body(
			"- [a/b#1](u) - x (found by reviewer Pullfrog; severity High; replaces https://github.com/a/b/pull/8; incident 9)",
			"- [a/b#2](u) - y (found by check; replaces [a/b#7](https://github.com/a/b/pull/7); severity low)",
			"- [a/b#3](u) - z (found by queue; severity huge; replaces a/b#6)",
		),
	);
	expect(first).toMatchObject({
		reviewer: "Pullfrog",
		severity: "high",
		replaces: { repository: "a/b", number: 8 },
		incident: "9",
	});
	expect(second).toMatchObject({ found: "check", severity: "low", replaces: { repository: "a/b", number: 7 } });
	// Neither a severity outside the scale nor a replaced fix named by anything but its URL is read.
	expect(third).toMatchObject({ found: "queue", severity: null, replaces: null });
	expect(
		refused(body("- [a/b#2](u) - y (found by check; replaces [a/b#7](https://github.com/a/b/pull/7))")),
	).toBeNull();
});

test("a reviewer name longer than a name is prose, and names no reviewer", () => {
	const [line] = causedBy(body(`- [a/b#1](u) - x (found by reviewer ${"word ".repeat(30)})`));
	expect(line).toMatchObject({ found: "reviewer", reviewer: null });
});

test("a merged fix's breakages: one per culprit and incident, in any repository, never the fix itself", () => {
	const fix = {
		repository: "acme/app",
		number: 20,
		created: "2030-01-01T00:00:00.000Z",
		body: body(
			"- [acme/app#3](u) - x (found by reviewer Pullfrog; severity medium; replaces https://github.com/acme/app/pull/19)",
			"- [acme/app#3](u) - x again (found by person)",
			"- [Acme/App#4](u) - y (found by canary; incident INC-1; replaces https://github.com/acme/lib/pull/2)",
			"- [acme/lib#6](u) - in another repository (found by check; replaces https://github.com/acme/app/pull/18)",
			"- [acme/lib#20](u) - another repository's PR of the same number (found by check)",
			"- [acme/app#20](u) - itself (found by check)",
			"- [acme/app#5](u) - z",
		),
	};
	const culprit = (number: number) => ({ number, merged: null, tier: null, size: null, writers: [], reviewers: [] });
	expect(breakagesOf(fix)).toEqual([
		{
			repository: "acme/app",
			culprit: culprit(3),
			fix: 20,
			incident: null,
			found: "reviewer",
			at: fix.created,
			reviewer: "Pullfrog",
			severity: "medium",
			replaces: 19,
		},
		// What a line does not say is left out; a replaced fix in another repository names it.
		{
			repository: "acme/app",
			culprit: culprit(4),
			fix: 20,
			incident: "INC-1",
			found: "canary",
			at: fix.created,
			replaces: 2,
			replacesRepository: "acme/lib",
		},
		// A culprit in another repository names the fix's, and a replaced fix in the fix's own names none.
		{
			repository: "acme/lib",
			culprit: culprit(6),
			fix: 20,
			incident: null,
			found: "check",
			at: fix.created,
			replaces: 18,
			fixRepository: "acme/app",
		},
		{
			repository: "acme/lib",
			culprit: culprit(20),
			fix: 20,
			incident: null,
			found: "check",
			at: fix.created,
			fixRepository: "acme/app",
		},
		{
			repository: "acme/app",
			culprit: culprit(5),
			fix: 20,
			incident: null,
			found: null,
			at: fix.created,
		},
	]);
	expect(breakagesOf({ ...fix, body: "No culprit.\n" })).toEqual([]);
});

test("an incident runs to its field's end, a line naming no finder keeps its fields, and no PR is numbered 0", () => {
	const [spaced, unfound] = causedBy(
		body("- [a/b#1](u) - x (found by canary; incident deploy 42)", "- [a/b#2](u) - y (incident INC-3; severity low)"),
	);
	expect(spaced).toMatchObject({ found: "canary", incident: "deploy 42" });
	expect(unfound).toMatchObject({ found: null, incident: "INC-3", severity: "low" });
	expect(causedBy(body("- [a/b#0](u) - x (found by check; replaces https://github.com/a/b/pull/0)"))).toEqual([]);
	expect(
		causedBy(body("- [a/b#1](u) - x (found by check; replaces https://github.com/a/b/pull/0)"))[0]?.replaces,
	).toBeNull();
});
