import { expect, test } from "bun:test";

import {
	addsPlans,
	ALWAYS_HIGH,
	BUILT_IN_LOW,
	codeSpan,
	highReason,
	INSTRUCTIONS,
	instructionPaths,
	lowCovering,
	lowPaths,
	matches,
	parseRiskFile,
	patternError,
	recordedRisk,
} from "../packages/core/src/core";
import { markdown } from "../packages/core/src/core/doc";

test("a pattern is a path from the root whose * stays in a segment and whose ** spans segments", () => {
	const cases: [string, string, boolean][] = [
		// A plain path matches itself and everything under it, with or without a trailing slash.
		["src/billing", "src/billing", true],
		["src/billing", "src/billing/charge.ts", true],
		["src/billing/", "src/billing/charge.ts", true],
		["src/billing", "src/billing-old/charge.ts", false],
		["src/billing", "lib/src/billing/charge.ts", false],
		// `*` and `?` stay within one segment, from the root.
		["*.md", "RISK.md", true],
		["*.md", "docs/guide.md", false],
		["src/*/wire.ts", "src/moq/wire.ts", true],
		["src/*/wire.ts", "src/moq/lite/wire.ts", false],
		["v?.proto", "v2.proto", true],
		["v?.proto", "v10.proto", false],
		// `**` is any number of segments, none included.
		["**/*.proto", "wire.proto", true],
		["**/*.proto", "a/b/wire.proto", true],
		["src/**/wire.ts", "src/wire.ts", true],
		["src/**/wire.ts", "src/a/b/wire.ts", true],
		["src/**", "src", true],
		["src/**", "src/a/b", true],
		["**", "anything/at/all", true],
		// Adjacent `**` segments match what one does.
		["**/**/wire.proto", "wire.proto", true],
		["**/**/wire.proto", "a/b/wire.proto", true],
		["src/**/**/wire.ts", "src/wire.ts", true],
		["src/**/**/wire.ts", "src/a/wire.ts", true],
		["src/**/**", "src/a/b", true],
		["src/**/**", "lib/a", false],
		// A line break in a path is just another character, so it escapes no `**` or directory rule.
		["src/**", "src/a\nb/c.ts", true],
		["**", "a\nb", true],
		["src/**/wire.ts", "src/a\nb/wire.ts", true],
		["src/billing", "src/billing/a\nb.ts", true],
		["src/billing/", "src/billing/\n", true],
		["*.md", "a\nb.md", true],
		// Regular expression characters are literal.
		["a.b+c", "a.b+c", true],
		["a.b+c", "aXbbc", false],
	];
	for (const [pattern, path, expected] of cases) {
		expect(patternError(pattern), pattern).toBeNull();
		expect(matches(pattern, path), `${pattern} ${path}`).toBe(expected);
	}
	for (const [pattern, why] of [
		["", "empty"],
		["/etc", "starts with /"],
		["src//x", "empty, `.`, or `..` segment"],
		["../x", "`..` segment"],
		["src/**x", "whole segment"],
		["{a,b}", "do not support"],
		["src/[ab]", "do not support"],
		["has space", "do not support"],
	] as const)
		expect(patternError(pattern), pattern).toContain(why);
});

test("the built-in high paths hold the risk file, workflows, and actions", () => {
	const held = (path: string) => ALWAYS_HIGH.some((rule) => matches(rule.pattern, path));
	expect(held("RISK.md")).toBe(true);
	expect(held(".github/workflows/ci.yml")).toBe(true);
	expect(held(".github/actions/setup/action.yml")).toBe(true);
	expect(held(".github/dependabot.yml")).toBe(false);
	expect(held("docs/RISK.md")).toBe(false);
});

test("a risk file's ## High list is each backticked pattern and its reason; the rest is prose", () => {
	const text = [
		"# Risk",
		"",
		"Customers run the relay; the CLI is for contributors.",
		"",
		"## High",
		"",
		"The paths below always need a person.",
		"",
		"- `src/billing/` - charges customers,",
		"  and refunds are manual",
		"* `**/*.proto` - peers on older releases read the wire format",
		"",
		"## Customer-facing",
		"",
		"- `not/a/rule` - prose under another heading is never a rule",
	].join("\r\n");
	expect(parseRiskFile(text)).toEqual({
		high: [
			{ pattern: "src/billing/", reason: "charges customers, and refunds are manual" },
			{ pattern: "**/*.proto", reason: "peers on older releases read the wire format" },
		],
		low: [],
		problems: [],
	});
	expect(parseRiskFile("# Risk\n\nNothing is always high here.\n")).toEqual({
		high: [],
		low: [],
		problems: [],
	});

	const broken = parseRiskFile(
		[
			"## High",
			"",
			"- `/etc` - absolute",
			"- `src/` without a dash",
			"- src/ - not backticked",
			"- `deploy/` - nested",
			"  - `deploy/prod` - inside",
			"",
			"## High",
		].join("\n"),
	);
	expect(broken.high).toEqual([]);
	expect(broken.problems).toEqual([
		"RISK.md has 2 ## High sections; merge them into one",
		"RISK.md:3: `/etc` is no pattern: it starts with /, but a pattern is a path from the repository root",
		"RISK.md:4: a `## High` item is a backticked pattern, ` - `, and why its change is high",
		"RISK.md:5: a `## High` item is a backticked pattern, ` - `, and why its change is high",
		"RISK.md:6: a `## High` item is a backticked pattern, ` - `, and why its change is high",
	]);
});

test("the review record's risk reads back, and a record without one names none", () => {
	const record = (lines: string[]) =>
		["Summary.", "", "## Review", "", "Rewritten by `quest review` after each round.", "", ...lines].join("\r\n");
	const head = "a".repeat(40);
	expect(
		recordedRisk(
			record([
				`- Head: ${head}`,
				"- Base: origin/main at bbbbbbbbbbbb",
				"- Risk: high, ``` ``ships`` to peers ```",
				"- Classified: low by Codex, gpt-6.2-sol, low effort, session `thread-9`",
			]),
		),
	).toEqual({
		tier: "high",
		reason: "``ships`` to peers",
		classified: "low",
		by: "model",
		session: "thread-9",
		head,
		overridden: null,
		riskFile: "none",
	});
	expect(
		recordedRisk(
			record([
				"- Head: aaaaaaaaaaaa, named in full once no reviewer reports a finding",
				"- Risk: high, `it changes RISK.md, which is always high: it sets the tier of every later change`",
				"- Classified: high by the always-high paths",
			]),
		),
	).toMatchObject({ classified: "high", by: "paths", session: null, head: "aaaaaaaaaaaa" });
	expect(recordedRisk(record([`- Head: ${head}`]))).toBeNull();
	expect(recordedRisk("Summary.\n\n## Models\n\n- Size: S\n")).toBeNull();
	// A risk line `quest review` did not write reads as malformed, never as no record.
	const malformed = (lines: string[]) => recordedRisk(record([`- Head: ${head}`, ...lines]));
	expect(malformed(["- Risk: severe, `x`", "- Classified: low by default"])).toEqual({
		malformed: "the ## Review record's risk is malformed: severe, `x`",
	});
	expect(malformed(["- Risk: low, `x`"])).toEqual({
		malformed: "the ## Review record's risk is malformed: low, `x`",
	});
	expect(malformed(["- Risk:dire"])).toEqual({ malformed: "the ## Review record's risk is malformed: dire" });
	expect(malformed(["- Risk:low, `x`", "- Classified: low by default"])).toMatchObject({
		malformed: expect.any(String),
	});
	expect(malformed(["- Classified: low by default"])).toEqual({
		malformed: "the ## Review record's risk is malformed: it has no - Risk: line",
	});
});

test("a risk file's ## Low list is each backticked pattern and why a low change there needs no pick", () => {
	const text = [
		"# Risk",
		"",
		"## Low",
		"",
		"A low change to these lands without a pick.",
		"",
		"- `docs/**` - documentation no other repository reads",
		"- `**/*.test.ts` - tests,",
		"  which run before anything ships",
		"",
		"## High",
		"",
		"- `src/billing/` - charges customers",
	].join("\n");
	expect(parseRiskFile(text)).toEqual({
		high: [{ pattern: "src/billing/", reason: "charges customers" }],
		low: [
			{ pattern: "docs/**", reason: "documentation no other repository reads" },
			{ pattern: "**/*.test.ts", reason: "tests, which run before anything ships" },
		],
		problems: [],
	});
	const broken = parseRiskFile(["## Low", "", "- `/docs` - rooted", "- docs/ - not backticked"].join("\n"));
	expect(broken.low).toEqual([]);
	expect(broken.problems).toEqual([
		"RISK.md:3: `/docs` is no pattern: it starts with /, but a pattern is a path from the repository root",
		"RISK.md:4: a `## Low` item is a backticked pattern, ` - `, and why a low change there needs no pick",
	]);
});

test("a change is low-covered only when a low path names every path it changes, none held high or never low", () => {
	const file = parseRiskFile(
		[
			"## Low",
			"",
			"- `docs/` - documentation",
			"- `docs/reference/` - generated reference",
			"- `**/*.md` - prose",
			"- `src/` - code",
			"- `*/**` - anything in a directory",
			"",
			"## High",
			"",
			"- `src/billing/` - charges customers",
		].join("\n"),
	);
	const low = lowPaths(file);
	const covering = (paths: string[]) =>
		lowCovering(low, [...ALWAYS_HIGH, ...file.high], paths)?.map((each) => each.pattern) ?? null;
	// The built-in plans path comes first, in every repository.
	expect(low[0]).toEqual(BUILT_IN_LOW[0]);
	expect(lowPaths(null)).toEqual([...BUILT_IN_LOW]);
	expect(covering(["quest/m0/done.md"])).toEqual(["quest/", "**/*.md", "*/**"]);
	// Each pattern naming a path covers, so narrowing one leaves the others standing.
	expect(covering(["docs/reference/api.md", "src/a.ts"])).toEqual([
		"docs/",
		"docs/reference/",
		"**/*.md",
		"src/",
		"*/**",
	]);
	// A file pattern never covers a directory whose name fits it, nor a directory pattern a file whose name does.
	expect(covering(["notes.md/run.ts"])).toEqual(["*/**"]);
	expect(covering(["README.md"])).toEqual(["**/*.md"]);
	expect(covering(["package.json"])).toBeNull();
	// One path no pattern names, a path held high, the risk file, or anything under .github/ is never covered.
	expect(covering(["docs/a.md", "package.json"])).toBeNull();
	expect(covering(["src/billing/charge.ts"])).toBeNull();
	expect(covering(["RISK.md"])).toBeNull();
	expect(covering([".github/CODEOWNERS"])).toBeNull();
	expect(covering([".github/dependabot.yml"])).toBeNull();
	// Nor any CODEOWNERS GitHub reads, though `**` would name it.
	for (const path of ["CODEOWNERS", "docs/CODEOWNERS"])
		expect(lowCovering([{ pattern: "**", reason: "anything" }], [], [path])).toBeNull();
	// A pattern listed twice, or the built-in one listed again, covers once.
	expect(lowPaths(parseRiskFile("## Low\n\n- `quest/` - plans\n- `quest/` - again\n")).map((l) => l.pattern)).toEqual(
		["quest/"],
	);
	// Nor is a change that touches no path.
	expect(covering([])).toBeNull();
	// A directory named without a trailing / or /** names the path itself only.
	expect(lowCovering([{ pattern: "src", reason: "code" }], [], ["src/main.ts"])).toBeNull();
});

test("only a removed plan or one cut without additions adds nothing to plans", () => {
	const file = (status: string, additions: number, deletions: number, filename = "quest/m0/a.md") => ({
		filename,
		status,
		additions,
		deletions,
	});
	expect(addsPlans([file("removed", 0, 3), file("modified", 0, 2)])).toBe(false);
	// Paths outside plans add nothing to them.
	expect(addsPlans([file("added", 5, 0, "docs/a.md")])).toBe(false);
	for (const each of [
		file("added", 1, 0),
		file("renamed", 0, 0),
		file("copied", 0, 0),
		file("modified", 1, 1),
		// A binary diff, or a mode change, GitHub counts no lines of, so nothing shows it only cuts.
		file("modified", 0, 0),
		file("changed", 0, 0),
	])
		expect(addsPlans([each])).toBe(true);
});

test("a code span renders its text whole, whatever backticks or edge spaces it holds", () => {
	for (const text of ["a", "a`b", "``", "`a", "a`", " a", "a ", " a ", "  a  ", " `a` ", " ", "  "]) {
		const paragraph = markdown(codeSpan(text)).children[0];
		expect(paragraph?.type === "paragraph" && paragraph.children).toEqual([
			expect.objectContaining({ type: "inlineCode", value: text }),
		]);
	}
});

test("the review record's override and risk file read back", () => {
	const record = (lines: string[]) =>
		["## Review", "", `- Head: ${"a".repeat(40)}`, "- Risk: low, `the maintainer says so`", ...lines].join("\n");
	expect(
		recordedRisk(
			record([
				"- Overridden: from medium by the maintainer",
				"- Classified: low by default",
				"- Risk file: 0123456789ab",
			]),
		),
	).toMatchObject({ tier: "low", overridden: "medium", riskFile: "0123456789ab" });
	expect(recordedRisk(record(["- Classified: low by default", "- Risk file: none"]))).toMatchObject({
		riskFile: "none",
	});
	// A record from before the line names no risk file, which counts as the base having none.
	expect(recordedRisk(record(["- Classified: low by default"]))).toMatchObject({ riskFile: "none" });
	const malformed = { malformed: "the ## Review record's override or risk file is malformed" };
	expect(recordedRisk(record(["- Classified: low by default", "- Overridden: by someone"]))).toEqual(malformed);
	// Like any risk line, one left alone makes a record whose risk is malformed, not absent.
	expect(recordedRisk(["## Review", "", "- Risk file: none"].join("\n"))).toEqual({
		malformed: "the ## Review record's risk is malformed: it has no - Risk: line",
	});
	// A full SHA would read as the reviewed head, so the record names the file by 12 characters.
	expect(recordedRisk(record(["- Classified: low by default", `- Risk file: ${"b".repeat(40)}`]))).toEqual(malformed);
});

test("agent instructions at any depth are held medium and never low, where ordinary docs are not", () => {
	const instructions = [
		"AGENTS.md",
		"packages/cli/AGENTS.md",
		"CLAUDE.md",
		"REVIEW.md",
		"AGENTS.override.md",
		"packages/cli/AGENTS.override.md",
		".claude/settings.json",
		".claude/settings.local.json",
		"packages/web/.claude/settings.json",
		"assets/skills/quest-start/SKILL.md",
		".claude/rules/prompting.md",
		".claude/skills/x/notes.md",
		".claude/agents/reviewer.md",
		".claude/commands/go.md",
		".agents/repo-rules/a.md",
		"packages/web/.agents/rules/b.md",
	];
	// A `settings.json` outside `.claude/` is ordinary configuration, not agent instructions.
	const docs = [
		"README.md",
		"CONTRIBUTING.md",
		"docs/guide.md",
		"settings.json",
		"config/.claude-settings.json",
		"src/agents/run.ts",
	];
	for (const pattern of INSTRUCTIONS) expect(patternError(pattern)).toBeNull();
	expect(instructionPaths([...docs, ...instructions])).toEqual(instructions);
	// A repository listing all Markdown as low still lands no instruction change on its tier alone.
	const low = lowPaths(parseRiskFile("## Low\n\n- `**/*.md` - prose\n- `**` - anything\n"));
	for (const path of instructions) expect(lowCovering(low, ALWAYS_HIGH, ["docs/a.md", path])).toBeNull();
	expect(lowCovering(low, ALWAYS_HIGH, ["docs/guide.md"])).not.toBeNull();
	// Nor does a rename out of an instruction path.
	expect(lowCovering(low, ALWAYS_HIGH, ["AGENTS.md", "docs/old-agents.md"])).toBeNull();
	expect(lowCovering(low, ALWAYS_HIGH, [".claude/settings.json", "config/settings.json"])).toBeNull();
	expect(lowCovering(low, ALWAYS_HIGH, ["config/settings.json", ".claude/settings.local.json"])).toBeNull();
	expect(lowCovering(low, ALWAYS_HIGH, ["config/settings.json"])).not.toBeNull();
	// A high pattern overlapping an instruction path still decides the tier, so the floor never lowers it.
	const high = [{ pattern: "**/settings.json", reason: "settings" }];
	expect(lowCovering(low, high, [".claude/settings.json"])).toBeNull();
	expect(highReason("## High\n\n- `**/settings.json` - settings\n", [".claude/settings.json"])).not.toBeNull();
});
