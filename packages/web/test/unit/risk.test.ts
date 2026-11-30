import { parseRiskFile } from "@kixel-ai/quest-core/core";
import { expect, test } from "vitest";
import { covering, titleType, withoutClass } from "../../src/risk";

const file = (items: string) => `# Risk\n\nProse.\n\n## Automatic\n\nWhy these.\n\n${items}\n## High\n\n- \`x\` - y\n`;
const names = (text: string) => parseRiskFile(text).classes.map((c) => c.name);

test("a class covers a change its record names when the base lists it and every path fits its scope", () => {
	const { classes } = parseRiskFile(file("- `docs` (`docs/`, `**/*.md`) - prose\n- `chore` - bumps\n"));
	expect(covering(classes, "docs", ["docs/a.txt", "src/b.md"])?.name).toBe("docs");
	expect(covering(classes, "docs", ["docs/a.txt", "src/b.ts"])).toBeNull();
	// A rename lists both sides, so a move out of the scope leaves it.
	expect(covering(classes, "docs", ["src/a.ts", "docs/a.ts"])).toBeNull();
	// An unscoped class takes the record's word alone.
	expect(covering(classes, "chore", ["src/b.ts", "bun.lock"])?.name).toBe("chore");
	expect(covering(classes, "tests", ["docs/a.md"])).toBeNull();
	// Nothing lands on its own that touches the risk file or .github, or changes nothing.
	expect(covering(classes, "docs", ["docs/a.md", "RISK.md"])).toBeNull();
	expect(covering(classes, "chore", [".github/workflows/ci.yml"])).toBeNull();
	expect(covering(classes, "chore", [".github/workflows/a\n.yml"])).toBeNull();
	expect(covering(classes, "chore", [])).toBeNull();
});

test("a title's commit type is the word before its scope, breaking mark, and colon", () => {
	expect(titleType("docs: fix a typo")).toBe("docs");
	expect(titleType("fix(queue)!: refuse a moved head")).toBe("fix");
	expect(titleType("Refuse a moved head")).toBeNull();
	expect(titleType("fix:no space")).toBeNull();
});

test("removing a class drops its whole item, wrapped lines too, and leaves the rest of the file as it was", () => {
	const text = file("- `docs` (`docs/`, `**/*.md`) - prose\n  nothing runs\n- `tests` (`test/`) - tests\n");
	const edited = withoutClass(text, "docs");
	expect(edited).toBe(file("- `tests` (`test/`) - tests\n"));
	expect(names(edited ?? "")).toEqual(["tests"]);
	expect(withoutClass(text, "tests")).toBe(file("- `docs` (`docs/`, `**/*.md`) - prose\n  nothing runs\n"));
	expect(withoutClass(text, "doc")).toBeNull();
	// A class listed only under another section, or the retired one, is not one.
	expect(withoutClass("## High\n\n- `docs` - x\n", "docs")).toBeNull();
	expect(withoutClass("## Merges on its own\n\n- `docs` - x\n", "docs")).toBeNull();
	// A heading indented as `parseRiskFile` still reads it.
	const indented = "  ## Automatic\n\n- `docs` - x\n- `tests` - y\n";
	expect(names(indented)).toEqual(["docs", "tests"]);
	expect(withoutClass(indented, "docs")).toBe("  ## Automatic\n\n- `tests` - y\n");
});

test("removing a list's first item right under a paragraph leaves the next item a list item", () => {
	const text = "# Risk\n\n## Automatic\nWhy these.\n1. `docs` - x\n2. `tests` (`test/`) - y\n";
	expect(names(text)).toEqual(["docs", "tests"]);
	const edited = withoutClass(text, "docs") ?? "";
	expect(edited).toBe("# Risk\n\n## Automatic\nWhy these.\n\n2. `tests` (`test/`) - y\n");
	expect(parseRiskFile(edited)).toMatchObject({
		classes: [{ name: "tests", scope: ["test/"], rule: "y" }],
		problems: [],
	});
});

test("removing a class drops every item the reader takes as it: a repeat, a numbered item, and extra spaces", () => {
	const text = file("1.  `docs` - x\n2. `tests` - y\n3. `docs` (`notes/`) - z\n");
	expect(parseRiskFile(text).problems).toEqual(["RISK.md lists the class `docs` twice"]);
	const edited = withoutClass(text, "docs");
	expect(edited).toBe(file("2. `tests` - y\n"));
	expect(parseRiskFile(edited ?? "")).toMatchObject({
		classes: [{ name: "tests", scope: null, rule: "y" }],
		problems: [],
	});
});
