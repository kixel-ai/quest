import { expect, test } from "vitest";
import { isRelease, other, parseReleases } from "../../src/release";

test("each item of the releases section is one branch pattern and why, and a wrong one is a problem with its line", () => {
	const text =
		"# Risk\n\n## Automatic\n\n- `docs` (`docs/`) - prose\n\n## Releases\n\nProse.\n\n- `release-plz-*` - release-plz\n- `release/**` - by hand\n- release - no backticks\n- `/release` - rooted\n- `a`, `b` - two\n\n## High\n\n- `src/` - code\n";
	const read = parseReleases(text);
	expect(read.patterns).toEqual(["release-plz-*", "release/**"]);
	expect(read.problems).toEqual([
		expect.stringMatching(/^RISK\.md:13: an item is/),
		"RISK.md:14: `/release` is no pattern: it starts with /, but a pattern is a path from the repository root",
		expect.stringMatching(/^RISK\.md:15: an item is/),
	]);
	expect(isRelease(read, "release-plz-2030-03-04T12-00-00Z")).toBe(true);
	expect(isRelease(read, "release/1.x/hotfix")).toBe(true);
	expect(isRelease(read, "quest/m0/release-plz-x")).toBe(false);
	expect(parseReleases("```\n## Releases\n\n- `release-*` - x\n```\n")).toEqual({ patterns: [], problems: [] });
});

test("branch patterns and errors fit in GitHub's check summary", () => {
	const names = Array.from({ length: 50 }, (_, i) => `release-${i}-${"x".repeat(2000)}`);
	const { summary } = other({ patterns: names, problems: names.map((name) => `Invalid pattern: ${name}`) });
	expect([...summary].length).toBeLessThanOrEqual(65_535);
	expect(summary).toMatch(/and \d+ more/);
});
