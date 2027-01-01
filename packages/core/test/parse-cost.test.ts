import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { markdown, PARSE_BUDGET, parse, parseCost, TooComplex } from "../src/doc";
import { Refusal } from "../src/errors";
import { issueReferences } from "../src/issues";
import {
	afkUnsure,
	causedBy,
	decisions,
	handBackWaits,
	handedBack,
	hasActionWait,
	listsReview,
	models,
	patchPrBody,
	questItems,
	recordedSize,
	retires,
	sectionText,
	unreadable,
	validatePrBodyWrite,
	withoutHandBack,
} from "../src/pr-body";
import { settlesReview } from "../src/pr-body-policy";
import { evaluatePr } from "../src/pr-policy";
import { supersededPulls } from "../src/supersedes";

/** GitHub's longest PR body. */
const LONGEST = 65_536;
const fill = (unit: string, length: number) => unit.repeat(Math.max(1, Math.floor(length / unit.length)));
const pair = (open: string, close: string) => (length: number) => {
	const levels = Math.max(1, Math.floor(length / (open.length + close.length)));
	return `${open.repeat(levels)}a${close.repeat(levels)}`;
};

/** Bodies made only of structure, which no real one is. */
const NESTED: Record<string, (length: number) => string> = {
	"bullets in bullets": (n) => `${fill("- ", n)}a`,
	"numbers in numbers": (n) => `${fill("1. ", n)}a`,
	"tabbed bullets": (n) => `${fill("-\t", n)}a`,
	"quotes in quotes": (n) => `${fill(">", n)}a`,
	"quotes in bullets": (n) => `${fill("- >", n)}a`,
	"blank lines in nested bullets": (n) => `${"- ".repeat(64)}a${fill("\n", n)}`,
	"lines running past a quote": (n) => `> a\n${fill("a\n", n)}`,
	"lines running past a bullet": (n) => `- a\n${fill("a\n", n)}`,
	"quotes between blank lines": (n) => fill("> a\n\n", n),
	"bullets in quotes between blank lines": (n) => fill("> - a\n\n", n),
	"bullets in numbers, line by line": (n) => fill("1. - a\n", n),
	"headings that end quotes": (n) => fill("> a\n# b\n", n),
	"underlined headings": (n) => fill("a\n=\n", n),
	"emphasis in emphasis": pair("*a ", "a* "),
	"mixed emphasis": pair("*a **a ", "b** b* "),
	"one long run of emphasis": pair("*", "*"),
	"strikethrough in strikethrough": pair("~a ", "a~ "),
	"images in images": pair("![", "](b)"),
	"bullets after a byte order mark": (n) => `\uFEFF${fill("- ", n)}a`,
	"emphasis across lines of no-break spaces": (n) => fill(`${"a* ".repeat(50)}\n\u00A0\n`, n),
	"links with open titles": (n) => `${fill("[a](b (", n / 4)}${fill("a ", (3 * n) / 4)}`,
	"bracketed words": (n) => fill("[a]", n),
	"unclosed links": (n) => fill('[a](b "', n),
	"unclosed instructions": (n) => `a ${fill("<?", n)}`,
	"unclosed declarations": (n) => `a ${fill("<!a ", n)}`,
};

/** Plain bodies, read at any length GitHub takes. */
const FLAT: Record<string, (length: number) => string> = {
	bullets: (n) => fill("- a\n", n),
	"bullets, CRLF": (n) => fill("- a\r\n", n),
	tasks: (n) => fill("- [ ] Maintainer: a\n", n),
	"quoted lines": (n) => fill("> a\n", n),
	lines: (n) => fill("a\n", n),
	headings: (n) => fill("# a\n", n),
	paragraphs: (n) => fill("*a* [b](c)\n\n", n),
	table: (n) => `|a|b|\n|-|-|\n${fill("|a|b|\n", n)}`,
	code: (n) => `\`\`\`\n${fill("    a = b\n", n)}\`\`\`\n`,
	"a log of snake_case names": (n) => `\`\`\`\n${fill("test pr_body::reads_the_longest_body_of ... ok\n", n)}\`\`\`\n`,
	spaces: (n) => `a${" ".repeat(n)}b`,
	words: (n) => fill("word ", n),
};

/** The characters `run` reads and the array items it moves, whatever the host's load. */
function steps(run: () => unknown): number {
	let count = 0;
	const { charCodeAt } = String.prototype;
	const { slice, splice } = Array.prototype;
	String.prototype.charCodeAt = function (at) {
		count++;
		return charCodeAt.call(this, at);
	};
	Array.prototype.slice = function (...args) {
		const taken = slice.apply(this, args);
		count += taken.length;
		return taken;
	};
	Array.prototype.splice = function (this: unknown[], ...args: unknown[]) {
		count += Math.max(0, this.length - Number(args[0])) + args.length;
		return (splice as (...args: unknown[]) => unknown[]).apply(this, args);
	} as typeof splice;
	try {
		run();
	} finally {
		String.prototype.charCodeAt = charCodeAt;
		Array.prototype.slice = slice;
		Array.prototype.splice = splice;
	}
	return count;
}

const deep = NESTED["bullets in bullets"]!(LONGEST);

describe("parse cost", () => {
	/** What reading `text` may take: one pass over it, and its estimate. */
	const bound = (text: string) => 250 * (text.length + 20) + 16 * parseCost(text);

	test.each(Object.keys(FLAT))("reads the longest body of %s", (name) => {
		const form = FLAT[name]!;
		expect(parseCost(form(LONGEST))).toBeLessThan(PARSE_BUDGET);
		const text = form(8192);
		expect(steps(() => markdown(text))).toBeLessThan(bound(text));
	});

	test.each(Object.keys(NESTED))("refuses a body made only of %s", (name) => {
		const form = NESTED[name]!;
		const longest = form(LONGEST);
		expect(steps(() => expect(() => markdown(longest)).toThrow(TooComplex))).toBeLessThan(LONGEST);
		for (const length of [256, 1024]) {
			const text = form(length);
			expect(steps(() => markdown(text))).toBeLessThan(bound(text));
		}
	});

	test("estimates any mix of markers high enough", () => {
		const unit = fc.string({
			unit: fc.constantFrom(
				"- ",
				"1. ",
				">",
				"*",
				"**",
				"_",
				"~",
				"`",
				"[",
				"![",
				"](b)",
				"](b (",
				"\u00A0",
				"\uFEFF",
				"a_b",
				"]",
				"<?",
				"a",
				" ",
				"\n",
				"\n\n",
				"  ",
				"=",
				"|",
			),
			minLength: 1,
			maxLength: 8,
		});
		const mix = fc.array(fc.tuple(unit, fc.integer({ min: 1, max: 80 })), { minLength: 1, maxLength: 4 });
		fc.assert(
			fc.property(mix, (parts) => {
				const text = parts.map(([part, times]) => part.repeat(times)).join("");
				expect(steps(() => markdown(text))).toBeLessThan(bound(text));
			}),
			{ numRuns: 300 },
		);
	});

	test("counts no cost for plain prose and little for an ordinary body", () => {
		expect(parseCost("a b c\n\nd e f\n")).toBe(0);
		const body = `## Summary\n\n${"- **a** [b](c)\n  - `d`\n".repeat(20)}\n## Decisions\n\n- Agent: e\n`;
		expect(parseCost(body)).toBeLessThan(PARSE_BUDGET / 100);
	});

	test("names the quest it cannot read", () => {
		expect(() => parse("quest/a.md", deep)).toThrow(/^quest\/a\.md nests or marks up too much Markdown/);
	});
});

describe("an unreadable body", () => {
	const hidden = `## Summary\n\na\n\n${deep}`;

	test("holds its PR from every reader that could land it", () => {
		expect(unreadable(hidden)).toContain("simplify it");
		expect(handedBack(hidden)).toBe(true);
		expect(hasActionWait(hidden)).toBe(true);
		expect(handBackWaits(hidden)).toMatchObject([{ party: "Maintainer", kind: "action" }]);
		expect(decisions(hidden).map(({ by }) => by)).toEqual(["afk-unsure"]);
		expect(afkUnsure(hidden)).toBe(1);
		expect(settlesReview(hidden, { orchestrator: true })).toBe(false);
	});

	test.each(["manual_land", "auto_land"] as const)("is refused by %s with the reason", (mode) => {
		const { action, blockers } = evaluatePr({ body: hidden, afkUnsure: afkUnsure(hidden) }, mode);
		expect(action).toBe("refuse");
		expect(blockers.find(({ code }) => code === "maintainer_wait")?.detail).toBe(unreadable(hidden));
	});

	test("says nothing else, and fails no reader", () => {
		expect(recordedSize(hidden)).toBeNull();
		expect(models(hidden)).toEqual({ sizes: [], implementers: [] });
		expect(causedBy(hidden)).toEqual([]);
		expect(listsReview(hidden)).toBe(false);
		expect(sectionText(hidden, "Validation")).toBeNull();
		expect(retires(hidden, { owner: "o", repo: "r" })).toBeNull();
		expect(issueReferences(`Closes #1\n\n${deep}`, "o/r", true).size).toBe(0);
		expect(supersededPulls(`Supersedes: #1\n\n${deep}`, "o/r", 2)).toEqual([]);
	});

	test("is never edited in part, and only a maintainer replaces it", () => {
		expect(() => patchPrBody(hidden, [{ op: "append", section: "Decisions", item: "Agent: a" }])).toThrow(Refusal);
		expect(() => withoutHandBack(hidden)).toThrow(Refusal);
		expect(() => questItems(hidden, "Waiting")).toThrow(Refusal);
		const asked = { allowGovernanceBypass: true };
		const unasked = { allowGovernanceBypass: false };
		expect(validatePrBodyWrite(hidden, asked)).toEqual([unreadable(hidden)!]);
		expect(validatePrBodyWrite("a", { before: hidden, ...unasked })).toHaveLength(1);
		expect(validatePrBodyWrite("a", { before: hidden, ...asked })).toEqual([]);
	});
});

test("joins an item's lines as one, whatever whitespace wraps them", () => {
	const space = fc.string({ unit: fc.constantFrom(" ", "\t", "\n", "  \n  ", "a", "b c"), maxLength: 30 });
	fc.assert(
		fc.property(space, (written) => {
			const [item] = decisions(`## Decisions\n\n- x${written.replace(/\n\s*/g, "\n  ")}y\n`);
			const source = `x${written.replace(/\n\s*/g, "\n  ")}y`;
			if (/\n\s*\n/.test(source)) return;
			expect(item?.text).toBe(source.trim().replace(/\s*\n\s*/g, " "));
		}),
	);
});

test("reads a culprit's fields whatever spaces follow them", () => {
	const line = (tail: string) => `## Caused by\n\n- o/r#1 - x (found by check; severity low)${tail}\n`;
	for (const tail of ["", ".", " ", " . ", "  .  "]) expect(causedBy(line(tail))).toMatchObject([{ found: "check" }]);
	expect(causedBy(line(`${" ".repeat(60_000)}b`))).toMatchObject([{ found: null }]);
});
