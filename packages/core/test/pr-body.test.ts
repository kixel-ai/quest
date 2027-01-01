import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { refused } from "../src/caused";
import { InputError, Refusal } from "../src/forge";
import { issueReferences } from "../src/issues";
import {
	afkUnsure,
	causedBy,
	causedByItem,
	decisions,
	hasActionWait,
	invalidReviewLines,
	listsReview,
	models,
	type NewCaused,
	patchPrBody,
	recordedSize,
	retirementBody,
	retires,
	validatePrBodyWrite,
	withoutHandBack,
} from "../src/pr-body";
import { settlesReview } from "../src/pr-body-policy";

const deciders = (...items: string[]) =>
	decisions(`## Decisions\n\n${items.map((item) => `- ${item}`).join("\n")}\n`).map(({ by, text }) => [by, text]);

describe("decisions", () => {
	test("reads every decider, whatever emphasis, code span, case, or checkbox its label wears", () => {
		expect(
			deciders(
				"AFK (unsure): a",
				"`AFK (unsure):` b",
				"**AFK (unsure):** c",
				"**`AFK (unsure)`**: d",
				"_AFK_ (unsure): e",
				"afk(unsure) f",
				"[ ] AFK (unsure): g",
				"<b>AFK (unsure)</b>: h",
			).map(([by]) => by),
		).toEqual(Array(8).fill("afk-unsure"));
		expect(
			deciders("AFK: a", "`Maintainer:` b", "**Advisor**: c", "*Agent:* d", "Triage: **e** f", "Agents: g", "Kept x"),
		).toEqual([
			["afk", "a"],
			["maintainer", "b"],
			["advisor", "c"],
			["agent", "d"],
			["triage", "**e** f"],
			[null, "Agents: g"],
			[null, "Kept x"],
		]);
	});

	test("an item struck through, in a fence, a comment, a quote, or another section holds nothing", () => {
		const item = "- AFK (unsure): x";
		for (const body of [
			"## Decisions\n\n- ~~AFK (unsure): x~~\n",
			`## Decisions\n\n\`\`\`\n${item}\n\`\`\`\n`,
			`## Decisions\n\n- Agent: like\n  ~~~\n  ${item}\n  ~~~\n`,
			`## Decisions\n\n<!--\n${item}\n-->\n`,
			`## Decisions\n\n> ${item}\n`,
			`## Notes\n\n${item}\n`,
			`\`\`\`\n## Decisions\n\n${item}\n\`\`\`\n`,
		])
			expect(afkUnsure(body)).toBe(0);
		// A nested item, another section of the same title, and a wrapped line all count.
		expect(afkUnsure(`## Decisions\n\n- Group\n  ${item}\n\n## Models\n\n## decisions\n\n- AFK\n  (unsure): y\n`)).toBe(
			2,
		);
	});
});

test("## Models reads bare lines and items alike, never a fenced example", () => {
	const example = "```\n## Models\n\nSize: XL\nImplementer: x\n```\n";
	const body = `${example}\n## Models\n\n${example}\nSize: M\nImplementer: a\n\n- Implementer: b\n- Size:\n\n## Other\n\nSize: S\n`;
	expect(models(body)).toEqual({ sizes: ["M", ""], implementers: ["Implementer: a", "Implementer: b"] });
	expect(recordedSize(body)).toBe("M");
	expect(recordedSize(example)).toBeNull();
	expect(recordedSize("## Models\r\n\r\nSize: huge\r\n- Size: L\r\n")).toBe("L");
});

test("a retirement body names its PR and base only to its own repository, and never from a fence", () => {
	const body = retirementBody(
		"https://x/q.md",
		"quest/m0/a_b.md",
		"https://github.com/Acme/my_proj/pull/7",
		"release/1_x",
	);
	const acme = { owner: "acme", repo: "my_proj" };
	expect(retires(`Hi.\n\n${body}\n`, acme)).toEqual({ number: 7, base: "release/1_x" });
	expect(retires(body, { ...acme, repo: "other" })).toBeNull();
	expect(retires(`\`\`\`\n${body}\n\`\`\``, acme)).toBeNull();
});

test("a retirement body closes the retired quest's issues and still names its PR", () => {
	const body = retirementBody("https://x/q.md", "quest/m0/a.md", "https://github.com/acme/p/pull/7", "stable", [
		"acme/p#3",
	]);
	expect(body).toEndWith("\n\nCloses acme/p#3");
	expect(retires(body, { owner: "acme", repo: "p" })).toEqual({ number: 7, base: "stable" });
	expect(issueReferences(body, "acme/p", true)).toEqual(new Set(["acme/p#3"]));
});

test.each<[string, string, string, boolean]>([
	["each cited place named", "- `pick` `a/b.md:1`: x\n- c.ts:2 y", "- Maintainer: `a/b.md:1` and c.ts:2, as is", true],
	["items nested under a lead-in", "- Flagged:\n  - `a.ts:1`: x", "- Maintainer: a.ts:1 stays", true],
	["an older entry about the same file", "- a.ts:40 x", "- Maintainer: keep the retry in a.ts", false],
	[
		"extensionless paths",
		"- justfile:12 x\n- CODEOWNERS:3 y",
		"- Maintainer: keep justfile:12 and CODEOWNERS:3.",
		true,
	],
	["a line range", "- pick a.ts:10-20 x", "- Maintainer: keep a.ts:10-20", true],
	["a pathless suffix", "- pick :42 choose", "- Maintainer: :42 stays", false],
	["a pathless range in prose", "- choose :42-44", "- Maintainer: :42-44 stays", false],
	["a pathless code span", "- pick `:42` choose", "- Maintainer: `:42` stays", false],
	["a line in prose after a seat", "- pick wants the retry kept at a.ts:4", "- Maintainer: a.ts:4 stays", true],
	[
		"a path with brackets",
		"- pick pages/users/[id].tsx:12 choose",
		"- Maintainer: pages/users/[id].tsx:12 stays",
		true,
	],
	["a shared suffix", "- pick pages/users/[id].tsx:12 choose", "- Maintainer: pages/posts/[slug].tsx:12 stays", false],
	["a full quoted path", "- pick `dir/a file.ts` choose", "- Maintainer: keep `dir/a file.ts`.", true],
	["a quoted prefix", "- pick `dir/a file.ts` choose", "- Maintainer: dir/a stays", false],
	["a quoted suffix", "- pick file.ts:3 choose", "- Maintainer: keep `dir/a file.ts:3`", false],
	[
		"a Markdown link citation",
		"- pick [packages/core/src/pr-body.ts:320](https://github.com/kixel-ai/quest/blob/main/packages/core/src/pr-body.ts#L320) choose",
		"- Maintainer: keep [packages/core/src/pr-body.ts:320](https://github.com/kixel-ai/quest/blob/main/packages/core/src/pr-body.ts#L320)",
		true,
	],
	[
		"a Markdown link destination is not a citation",
		"- pick [the line](https://github.com/kixel-ai/quest/blob/main/packages/core/src/pr-body.ts#L320) choose",
		"- Maintainer: keep packages/core/src/pr-body.ts:320",
		false,
	],
	[
		"a reference Markdown link citation",
		"- pick a.ts:1 choose",
		"- Maintainer: [a.ts:1][a-location]\n\n[a-location]: https://example.test/a",
		true,
	],
	["an unquoted path with spaces is ambiguous", "- pick dir/a file.ts choose", "- Maintainer: keep dir/a", false],
	[
		"an unquoted path with spaces cannot borrow a line suffix",
		"- pick dir/a file.ts:42 choose",
		"- Maintainer: keep file.ts:42",
		false,
	],
	[
		"a linked path with spaces",
		"- pick [dir/a file.ts](https://example.test/a) choose",
		"- Maintainer: keep `dir/a file.ts`",
		true,
	],
	["a Unicode path", "- pick 日本語/例.ts:7 choose", "- Maintainer: 日本語/例.ts:7 stays", true],
	["a file-wide decision", "- pick,second `justfile` choose", "- Maintainer: keep `justfile`", true],
	["a bare whole-file decision is ambiguous", "- pick justfile choose", "- Maintainer: keep `justfile`", false],
	[
		"a bare mention does not settle an explicit whole-file item",
		"- pick `quest/m0/new.md` choose",
		"- Maintainer: include quest/m0/new.md",
		false,
	],
	["a bare mention cannot undo a citation", "- pick `a.md` choose", "- Maintainer: keep `a.md` in a.md", true],
	[
		"a dotted title does not make a line ambiguous",
		"- pick packages/core/src/pr-policy.ts:255 `quest.toml` opts out",
		"- Maintainer: keep packages/core/src/pr-policy.ts:255",
		true,
	],
	[
		"a formatted path with an adjacent line",
		"- pick [src/a.ts](https://example.test/a):42 choose",
		"- Maintainer: keep [src/a.ts](https://example.test/a):42",
		true,
	],
	[
		"emphasis around a path reconstructs its line citation",
		"- pick **src/a.ts**:42 choose",
		"- Maintainer: **src/a.ts**:42 stays",
		true,
	],
	[
		"emphasis paths do not share a line suffix",
		"- pick **src/a.ts**:42 choose",
		"- Maintainer: **src/b.ts**:42 stays",
		false,
	],
	[
		"a different adjacent line stays unsettled",
		"- pick [src/a.ts](https://example.test/a):42 choose",
		"- Maintainer: keep [src/a.ts](https://example.test/a):17",
		false,
	],
	["a quoted whole file", "- `pick` `a/b.md`: compare with c.ts:2", "- Maintainer: keep `a/b.md`.", true],
	["a line cannot settle a whole file", "- pick a.ts choose", "- Maintainer: a.ts:30 stays", false],
	["another extension", "- pick a.ts choose", "- Maintainer: a.ts.js stays", false],
	["another line of the file", "- a.ts:4 x", "- Maintainer: a.ts:40 stays", false],
	["two choices in a place, one answered", "- a.ts:1 x\n- a.ts:1 y", "- Maintainer: a.ts:1 stays", false],
	[
		"two choices in a place, both answered",
		"- a.ts:1 x\n- a.ts:1 y",
		"- Maintainer: a.ts:1 x\n- Maintainer: a.ts:1 y",
		true,
	],
	["another file named", "- a.ts:1 x", "- Maintainer: lib/a.ts:1 stays", false],
	["an agent's entry", "- a.ts:1 x", "- Agent: a.ts:1 stays", false],
	["an item citing nothing", "- a.ts:1 x\n- the new flag", "- Maintainer: a.ts:1 and the new flag", false],
	["no items", "Prose about a.ts:1.", "- Maintainer: a.ts:1 stays", false],
	...["justfile:12", "docker/Dockerfile:3", ".github/CODEOWNERS:4", "app/[id]/page.tsx:3"].flatMap(
		(place): [string, string, string, boolean][] => [
			[`${place} bare`, `- pick ${place} choose`, `- Maintainer: ${place} stays`, true],
			[`${place} in code`, `- \`pick\` \`${place}\`: choose`, `- Maintainer: \`${place}\` stays`, true],
			[`${place} at another line`, `- \`pick\` \`${place}\`: choose`, `- Maintainer: \`${place}9\` stays`, false],
		],
	),
])("settlesReview: %s", (_, review, decided, expected) => {
	expect(settlesReview(`## Review\n\n${review}\n\n## Decisions\n\n${decided}\n`)).toBe(expected);
});

describe("## Review content", () => {
	const fix = `mechanical fix by quest-land: \`merge main\` (head ${"a".repeat(40)})`;
	const body = (text: string) => `## Review\n\n${text}\n`;

	test("allows only standalone repairs and cited leaves", () => {
		for (const content of ["", body(" \t"), body(`${fix}\n${fix}`)]) {
			expect(invalidReviewLines(content)).toEqual([]);
			expect(listsReview(content)).toBe(false);
		}
		for (const item of [
			"- a.ts:1 choose",
			"- pick `justfile` choose",
			"- second [a.ts](a.ts) choose",
			"- group\n  - a.ts:1 choose",
		]) {
			const content = body(`${fix}\n\n${item}`);
			expect(invalidReviewLines(content)).toEqual([]);
			expect(listsReview(content)).toBe(true);
			expect(validatePrBodyWrite(content, { allowGovernanceBypass: false })).toEqual([]);
		}
	});

	test.each([
		"No issues.",
		"<!-- no flagged decisions -->",
		"### Round 1",
		"> a.ts:1",
		"[ref]: a.ts",
		"- pick :2",
		"- pick `:2-4`",
		"- passed",
		"----",
	])("quotes %s, even beside a settled decision or with bypass", (line) => {
		const content = body(`- a.ts:1 choose\n\n${line}\n\n## Decisions\n\n- Maintainer: keep a.ts:1`);
		expect(invalidReviewLines(content)).toEqual([line]);
		expect(settlesReview(content)).toBe(false);
		const error = validatePrBodyWrite(content, { allowGovernanceBypass: true }).join("\n");
		expect(error).toContain(line);
		expect(error).toContain("## Validation");
	});

	test("checks every line, including fences, indented code, and repeated headings", () => {
		const content = body(`${fix}\nHistory.\n\n~~~\n- a.ts:1\n~~~`) + body(`    ${fix}`);
		expect(invalidReviewLines(content)).toEqual(["History.", "~~~", "- a.ts:1", "~~~", fix]);
		expect(listsReview(body(`    ${fix}`))).toBe(true);
	});
});

test("settlesReview accepts Orchestrator: entries only when orchestrator is enabled", () => {
	const body = "## Review\n\n- `pick` `a.ts:1`: choose\n\n## Decisions\n\n- Orchestrator: `a.ts:1` stays\n";
	expect(settlesReview(body)).toBe(false);
	expect(settlesReview(body, { orchestrator: true })).toBe(true);
	expect(decisions(body)).toEqual([{ index: 1, by: "orchestrator", text: "`a.ts:1` stays" }]);
});

test("hasActionWait flags checked-off and open Maintainer (action)/(PC) items but not decisions or outside waits", () => {
	expect(hasActionWait("## Waiting\n\n- [x] Maintainer: pick one\n")).toBe(false);
	expect(hasActionWait("## Waiting\n\n- [x] example/other: release\n")).toBe(false);
	expect(hasActionWait("## Waiting\n\n- [x] Maintainer (action): configure DNS\n")).toBe(true);
	expect(hasActionWait("## Waiting\n\n- [x] Maintainer (PC): sign notarization\n")).toBe(true);
	expect(
		hasActionWait(
			"## Waiting\n\n- [x] Maintainer (action): rotate key?\n  - Now (Recommended) - rotate\n  - Later - defer\n",
		),
	).toBe(true);
	expect(hasActionWait("## Waiting\n\n- Maintainer (action): deploy\n")).toBe(true);
	expect(hasActionWait("Summary.")).toBe(false);
});

describe("validated PR-body writes", () => {
	const governed =
		"Summary.\n\nSupersedes: #7\n\n## Waiting\n\n- [ ] Maintainer: pick one\n\n## Decisions\n\n- Agent: keep the flag\n\n## Review\n\n- pick src/a.ts:1: fix this\n\n## Models\n\n- Size: M\n";

	test("refuses governance damage while allowing a waiting item to be checked off", () => {
		expect(validatePrBodyWrite("Summary.", { before: governed, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([
				expect.stringContaining("## Waiting"),
				expect.stringContaining("## Decisions"),
				expect.stringContaining("Review"),
				expect.stringContaining("Supersedes"),
				expect.stringContaining("Size: M"),
			]),
		);
		const checked = governed.replace("- [ ] Maintainer", "- [x] Maintainer");
		expect(validatePrBodyWrite(checked, { before: governed, allowGovernanceBypass: false })).toEqual([]);
	});

	test("always refuses malformed waits and Implementer lines", () => {
		const body =
			"## Waiting\n\n- Maintainer: choose\n  - A (Recommended)\n  - B (Recommended)\n\n## Models\n\n- Size: M\n- Implementer: someone\n";
		expect(validatePrBodyWrite(body, { allowGovernanceBypass: true }).join("\n")).toContain("Implementer");
		expect(validatePrBodyWrite(body, { allowGovernanceBypass: true }).join("\n")).toContain("Recommended");
	});

	test("validates model size lines only when the Models section is written", () => {
		const malformed = "Summary.\n\n## Models\n\n- Size: huge\n- Size: M\n- Implementer: someone\n";
		const problems = validatePrBodyWrite(malformed, { allowGovernanceBypass: true });
		expect(problems.join("\n")).toContain("names 2 sizes");
		expect(problems.join("\n")).toContain("Implementer");
		expect(
			validatePrBodyWrite(malformed, { before: malformed, allowGovernanceBypass: true, section: "Summary" }),
		).toEqual([]);
	});

	test("replaceSection preserves every byte outside the target and inserts Summary after the preamble", () => {
		const body =
			"Claims x.\n\nSupersedes: #2\n\n## Models\n\n- Size: M\n\n## Validation\n\nold\n\n## Review\n\n- src/a.ts:1\n";
		const replaced = patchPrBody(body, [{ op: "replaceSection", section: "Validation", text: "new" }]);
		expect(replaced).toBe(
			"Claims x.\n\nSupersedes: #2\n\n## Models\n\n- Size: M\n\n## Validation\n\nnew\n\n## Review\n\n- src/a.ts:1\n",
		);
		const summary = patchPrBody("Claims x.\n\n## Models\n\n- Size: M\n", [
			{ op: "replaceSection", section: "Summary", text: "new summary" },
		]);
		expect(summary).toBe("Claims x.\n\n## Summary\n\nnew summary\n\n## Models\n\n- Size: M\n");
		const unheaded = patchPrBody("Claims x.\n\nOld summary.\n\nSupersedes: #2\n\n## Models\n\n- Size: M\n", [
			{ op: "replaceSection", section: "Summary", text: "new summary" },
		]);
		expect(unheaded).toBe("Claims x.\n\nnew summary\n\nSupersedes: #2\n\n## Models\n\n- Size: M\n");
		expect(
			patchPrBody("Fix the hook guards.\n\n## Models\n\n- Size: M\n", [
				{ op: "replaceSection", section: "Summary", text: "new summary" },
			]),
		).toBe("new summary\n\n## Models\n\n- Size: M\n");
		expect(
			patchPrBody("Closes https://github.com/kixel-ai/quest/issues/5\n\nOld summary.\n\n## Models\n\n- Size: M\n", [
				{ op: "replaceSection", section: "Summary", text: "new summary" },
			]),
		).toBe("Closes https://github.com/kixel-ai/quest/issues/5\n\nnew summary\n\n## Models\n\n- Size: M\n");
		expect(
			patchPrBody("Old summary.\n\n## Models\n\n- Size: M\n", [
				{ op: "replaceSection", section: "Summary", text: "new summary\n" },
			]),
		).toBe("new summary\n\n## Models\n\n- Size: M\n");
		expect(
			patchPrBody("Old summary.\n\n## Models\n\n- Size: M\n", [{ op: "replaceSection", section: "Summary", text: "" }]),
		).toBe("## Models\n\n- Size: M\n");
		expect(
			patchPrBody("Old summary.\n\nCloses #5\n\n## Models\n\n- Size: M\n", [
				{ op: "replaceSection", section: "Summary", text: "" },
			]),
		).toBe("Closes #5\n\n## Models\n\n- Size: M\n");
		expect(patchPrBody(body, [{ op: "replaceSection", section: "Validation", text: "" }])).toBe(
			"Claims x.\n\nSupersedes: #2\n\n## Models\n\n- Size: M\n\n## Validation\n\n## Review\n\n- src/a.ts:1\n",
		);
		const duplicated = patchPrBody("## Validation\n\nold\n\n## Validation\n\nolder\n\n## Models\n\n- Size: M\n", [
			{ op: "replaceSection", section: "Validation", text: "## Validation\n\nnew" },
		]);
		expect(duplicated).toBe("## Validation\n\nnew\n\n## Models\n\n- Size: M\n");
		const inserted = patchPrBody("## Models\n\n- Size: M\n", [
			{ op: "replaceSection", section: "Validation", text: "## Validation\n\nnew" },
		]);
		expect(inserted).toBe("## Models\n\n- Size: M\n\n## Validation\n\nnew\n");
	});

	test("normalizes prose waits with Markdown when a checkmark is added", () => {
		const before = "## Waiting\n\n- Maintainer: choose the `API` in [the guide](https://example.com)\n";
		const after = "## Waiting\n\n- [x] Maintainer: choose the API in the guide\n";
		expect(validatePrBodyWrite(after, { before, allowGovernanceBypass: false })).toEqual([]);
	});

	test("rejects maintainer aliases and uncited review deletion", () => {
		expect(
			validatePrBodyWrite("## Waiting\n\n- Human: choose\n", { allowGovernanceBypass: true }).join("\n"),
		).toContain("party 'Human'");
		const before = "## Review\n\n- keep this decision\n";
		expect(validatePrBodyWrite("## Review\n", { before, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([expect.stringContaining("Review decision")]),
		);
	});

	test("protects parsed supersession markers, prose waits, all decisions, and review questions", () => {
		const before =
			"## Waiting\n\nWhich API should we ship?\n\n## Decisions\n\n- Triage: keep the quest\n\n## Review\n\n- pick: should this flag be public?\n\n## Supersedes\n\n- Supersedes: #7\n";
		expect(
			validatePrBodyWrite(before.replace("Which API should we ship?", ""), { before, allowGovernanceBypass: false }),
		).toEqual(expect.arrayContaining([expect.stringContaining("deleting an unchecked ## Waiting item")]));
		expect(
			validatePrBodyWrite(before.replace("- pick: should this flag be public?", ""), {
				before,
				allowGovernanceBypass: false,
			}),
		).toEqual(expect.arrayContaining([expect.stringContaining("## Review")]));
		expect(
			validatePrBodyWrite(before.replace("- Supersedes: #7", ""), { before, allowGovernanceBypass: false }),
		).toEqual(expect.arrayContaining([expect.stringContaining("Supersedes")]));
		expect(
			validatePrBodyWrite(before.replace("- Triage: keep the quest", ""), { before, allowGovernanceBypass: false }),
		).toEqual(expect.arrayContaining([expect.stringContaining("## Decisions")]));
	});

	test("allows an agent to repair a pre-existing malformed wait but not delete it", () => {
		const before = "## Waiting\n\n- Maintainer: choose\n  - A (Recommended)\n  - B (Recommended)\n";
		const repaired = before.replace("B (Recommended)", "B");
		expect(validatePrBodyWrite(repaired, { before, allowGovernanceBypass: false })).toEqual([]);
		expect(validatePrBodyWrite("## Waiting\n", { before, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([expect.stringContaining("deleting an unchecked ## Waiting item")]),
		);
		const besideChecked =
			"## Waiting\n\n- [x] Maintainer: confirm the name\n- Maintainer: choose\n  - A (Recommended)\n  - B (Recommended)\n";
		expect(
			validatePrBodyWrite("## Waiting\n\n- [x] Maintainer: confirm the name\n", {
				before: besideChecked,
				allowGovernanceBypass: false,
			}),
		).toEqual(expect.arrayContaining([expect.stringContaining("deleting an unchecked ## Waiting item")]));
		expect(validatePrBodyWrite(repaired, { before: besideChecked, allowGovernanceBypass: false })).toEqual([]);
		expect(validatePrBodyWrite("## Waiting\n\n- service: release\n", { before, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([expect.stringContaining("deleting an unchecked ## Waiting item")]),
		);
	});

	test("settled waiting items may be removed", () => {
		const settled = "## Waiting\n\n- [x] Maintainer: choose\n";
		expect(validatePrBodyWrite("## Waiting\n", { before: settled, allowGovernanceBypass: false })).toEqual([]);
	});

	test("only a newly checked copy can settle an open wait with the same text", () => {
		const settled = "## Waiting\n\n- [x] Maintainer: choose\n";
		const before = `${settled}- Maintainer: choose\n  - A (Recommended)\n  - B (Recommended)\n`;
		expect(validatePrBodyWrite(settled, { before, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([expect.stringContaining("deleting an unchecked ## Waiting item")]),
		);
		const both = `${settled}- [x] Maintainer: choose\n`;
		expect(validatePrBodyWrite(both, { before, allowGovernanceBypass: false })).toEqual([]);
	});

	test("a settled physical action still requires a human pick when ready drops the section", () => {
		const before = "## Waiting\n\n- [x] Maintainer (PC): sign the build\n";
		expect(validatePrBodyWrite("## Waiting\n", { before, allowGovernanceBypass: false })).toEqual(
			expect.arrayContaining([expect.stringContaining("human pick")]),
		);
	});
});

describe("## Caused by", () => {
	const caused: NewCaused = {
		repository: "acme/proj",
		culprit: 12,
		found: "check",
		reviewer: null,
		severity: "low",
		replaces: null,
		incident: null,
		why: "dropped (some) rows",
	};

	test("a written item reads back as given and passes the landing check", () => {
		for (const given of [
			caused,
			{ ...caused, found: "reviewer" as const, reviewer: "Codex GPT 6" },
			{ ...caused, replaces: { repository: "acme/proj", number: 9 }, incident: "https://alerts.example/1; two" },
		]) {
			const body = patchPrBody("Fix.", [{ op: "cause", caused: given }]);
			const { why: _, ...fields } = given;
			expect(causedBy(body)).toEqual([{ ...fields, at: 5 }]);
			expect(refused(body)).toBeNull();
		}
	});

	test("naming a culprit again corrects its line, malformed or not, and leaves another incident's", () => {
		const body =
			"## Caused by\n\n- acme/proj#12 - broke it\n- Acme/Proj#12 - x (found by check; severity low; incident i1)\n";
		const corrected = patchPrBody(body, [{ op: "cause", caused }]);
		expect(corrected).toBe(body.replace("acme/proj#12 - broke it", causedByItem(caused)));
		expect(refused(corrected)).toBeNull();
		const again = patchPrBody(corrected, [{ op: "cause", caused: { ...caused, severity: "high" } }]);
		expect(causedBy(again).map(({ severity, incident }) => [severity, incident])).toEqual([
			["high", null],
			["low", "i1"],
		]);
	});

	test("refuses a correction that another paragraph in the item would undo", () => {
		for (const more of ["More context.", "(found by check; severity low)"]) {
			const body = `## Caused by\n\n- acme/proj#12 - broke it\n\n  ${more}\n`;
			expect(() => patchPrBody(body, [{ op: "cause", caused: { ...caused, severity: "high" } }])).toThrow(Refusal);
		}
	});

	test("refuses what would read back as something else", () => {
		for (const bad of [
			{ why: " " },
			{ culprit: 0 },
			{ why: "one\n\ntwo" },
			{ incident: "a) b" },
			{ incident: "a; severity high" },
			{ found: "reviewer" as const },
			{ found: "reviewer" as const, reviewer: "a; b" },
		])
			expect(() => causedByItem({ ...caused, ...bad })).toThrow(InputError);
	});
});

describe("patchPrBody", () => {
	const settleUnsure = (index: number, text: string | null = null) =>
		({ op: "settle", index, expect: null, by: "maintainer", text, orchestrator: false, unsure: true }) as const;
	const add = (body: string, item = "Agent: new") => patchPrBody(body, [{ op: "append", section: "Decisions", item }]);

	test("appends to the section's list, keeping its marker, line endings, and what follows", () => {
		expect(add("Hi.")).toBe("Hi.\n\n## Decisions\n\n- Agent: new\n");
		expect(add("## Decisions")).toBe("## Decisions\n\n- Agent: new");
		expect(add("## Decisions\n\nNone.\n\n## Models\n")).toBe("## Decisions\n\nNone.\n\n- Agent: new\n\n## Models\n");
		expect(add("## Decisions\r\n\r\n* Agent: a\r\n\r\nBot line\r\n")).toBe(
			"## Decisions\r\n\r\n* Agent: a\r\n* Agent: new\r\n\r\nBot line\r\n",
		);
		expect(add("## Decisions\n\n 1. Agent: a\n    - why\n")).toBe(
			"## Decisions\n\n 1. Agent: a\n    - why\n - Agent: new\n",
		);
		// A retry adds nothing twice.
		expect(add(add("Hi."))).toBe(add("Hi."));
	});

	test("every other byte stays, whatever surrounds the section", () => {
		const chunks = [
			"Prose  with trailing spaces  \n\n",
			"```md\n## Decisions\n\n- AFK (unsure): example\n```\n\n",
			"<!-- ## Decisions -->\n\n",
			"## Validation\n\n- ran\n\n\n",
			"> ## Decisions\n> - Agent: quoted\n\n",
			"| a | b |\n| - | - |\n| 1 | 2 |\n\n",
			"## Models\n\nSize: M\n\n🤖 Generated\n\n",
		];
		const section = "## Decisions\n\n- Agent: a\n- `AFK (unsure):` b — c\n\n";
		for (const eol of ["\n", "\r\n"])
			for (const before of ["", ...chunks])
				for (const after of ["", ...chunks]) {
					const wrap = (middle: string) => (before + middle + after).replaceAll("\n", eol);
					const body = wrap(section);
					expect(add(body)).toBe(wrap(section.replace("— c\n", "— c\n- Agent: new\n")));
					expect(patchPrBody(body, [settleUnsure(2)])).toBe(wrap(section.replace("AFK (unsure)", "Maintainer")));
					// Prose after the list belongs to the section, so only what a heading starts outlives it.
					if (after === "" || after.startsWith("## "))
						expect(patchPrBody(body, [{ op: "drop", section: "Decisions" }])).toBe(wrap(""));
				}
	});

	test("refuses an item the body would hide, or one that is not a single line", () => {
		expect(() => add("```\nunclosed")).toThrow(Refusal);
		expect(() => add("## Decisions\n\n<!-- unclosed")).toThrow(Refusal);
		for (const item of ["", "a\nb"]) expect(() => add("Hi.", item)).toThrow(InputError);
	});

	test("settles only the AFK (unsure) item named, keeping its markup, or replaces what it says", () => {
		const settle = (body: string, index: number, text: string | null = null) =>
			patchPrBody(body, [settleUnsure(index, text)]);
		const body = "## Decisions\n\n- **AFK (unsure): x** — why\n  - nested\n- Agent: y\n- **AFK** (unsure): z\n";
		expect(settle(body, 1)).toBe(body.replace("AFK (unsure): x", "Maintainer: x"));
		// The nested item counts, so the last one is the fourth.
		expect(settle(body, 4)).toBe(body.replace("**AFK** (unsure)", "**Maintainer**"));
		expect(settle(body, 1, "w instead")).toBe(body.replace("**AFK (unsure): x** — why", "Maintainer: w instead"));
		expect(() => settle(body, 3)).toThrow("pick the --index of one of these:\n1: x** — why\n4: z");
		expect(() => settle("## Decisions\n\n- Agent: y\n", 1)).toThrow("no AFK (unsure) decision left");
		const odd = "## Decisions\n\n- <b>AFK (unsure)</b>: x\n";
		expect(() => settle(odd, 1)).toThrow("settle it with --text");
		expect(settle(odd, 1, "x")).toBe("## Decisions\n\n- Maintainer: x\n");
	});

	test("prepends to a section, and drops every ## Waiting", () => {
		const note = { op: "prepend", section: "Review", text: "fixed" } as const;
		expect(patchPrBody("A\n\n## Review\n\nold", [note])).toBe("A\n\n## Review\n\nfixed\n\nold");
		expect(patchPrBody("A", [note])).toBe("A\n\n## Review\n\nfixed\n");
		expect(withoutHandBack("A\n\n## Waiting\n\n- x\n\n## B\n\nb\n\n## waiting\n")).toBe("A\n\n## B\n\nb");
	});
});

test("section replacements cannot introduce top-level ATX or setext headings", () => {
	fc.assert(
		fc.property(
			fc.constantFrom("# Waiting", "## Models", "Review\n===", "Waiting\n---"),
			fc.integer({ min: 0, max: 3 }),
			(heading, indent) => {
				const text = `text\n\n${" ".repeat(indent)}${heading}`;
				expect(() => patchPrBody("", [{ op: "replaceSection", section: "Validation", text }])).toThrow(Refusal);
			},
		),
	);
});

test("replacing a section round trips literal examples and preserves its neighbors", () => {
	fc.assert(
		fc.property(fc.string(), fc.constantFrom("\n", "\r\n"), (value, eol) => {
			const text = ["~~~", "## Review", JSON.stringify(value), "~~~"].join(eol);
			const original = ["## Validation", "", "old", "", "## Models", "", "- Size: M", ""].join(eol);
			const after = patchPrBody(original, [{ op: "replaceSection", section: "Validation", text }]);
			expect(after).toBe(original.replace("old", () => text));
			expect(patchPrBody(after, [{ op: "replaceSection", section: "Validation", text: "old" }])).toBe(original);
		}),
	);
});

test("a location cannot silently acquire a different question, even among duplicates", () => {
	fc.assert(
		fc.property(fc.nat(), fc.nat(), (line, value) => {
			const question = `- pick a.ts:${line}: ship option ${value}?`;
			const before = `## Review\n\n${question}\n${question}\n`;
			const options = { before, allowGovernanceBypass: false };
			expect(validatePrBodyWrite(before.replace("ship", "drop"), options).join(" ")).toContain("Review question");
			expect(validatePrBodyWrite(before + question, options)).toEqual([]);
		}),
	);
});

test("a reviewer seat change preserves the cited question", () => {
	const before = "## Review\n\n- pick a.ts:12 ship it?\n";
	expect(
		validatePrBodyWrite(before.replace("pick", "pick,second"), {
			before,
			section: "Review",
			allowGovernanceBypass: false,
		}),
	).toEqual([]);
});

test("a reference definition elsewhere cannot hide part of a review question", () => {
	const before = "## Summary\n\nOld\n\n## Review\n\n- pick a.ts:1 Should we [ship][only after approval]?\n";
	const after = before.replace("Old", "[only after approval]: https://example.com");
	expect(validatePrBodyWrite(after, { before, section: "Summary", allowGovernanceBypass: false }).join(" ")).toContain(
		"Review question",
	);
});

test.each(["[this proposal][proposal]", "![diagram][proposal]", "[proposal]"])(
	"a scoped edit cannot redirect %s in a review question",
	(reference) => {
		const summary = "[proposal]: https://example.com/old\n[unused]: https://example.com/other";
		const before = `## Summary\n\n${summary}\n\n## Review\n\n- pick a.ts:1 Adopt ${reference}?\n`;
		const edit = (text: string) =>
			validatePrBodyWrite(patchPrBody(before, [{ op: "replaceSection", section: "Summary", text }]), {
				before,
				section: "Summary",
				allowGovernanceBypass: false,
			});
		expect(edit(summary.replace("/old", "/new")).join(" ")).toContain("Review question");
		expect(edit(summary.replace("/other", "/new"))).toEqual([]);
	},
);

test("a section edit validates every changed governance section", () => {
	const before = "## Summary\n\nOld\n";
	const after = `${before}\n## Models\n\n- Implementer: someone\n\n## Waiting\n\n- Human: decide\n`;
	const reasons = validatePrBodyWrite(after, { before, section: "Summary", allowGovernanceBypass: true }).join(" ");
	expect(reasons).toContain("Implementer");
	expect(reasons).toContain("Human");
});
