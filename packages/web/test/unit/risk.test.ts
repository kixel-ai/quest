import { parseRiskFile } from "@kixel-ai/quest-core/core";
import { expect, test } from "vitest";
import { covering, type Rules, returnBranch, withoutLow } from "../../src/risk";

const file = (items: string) => `# Risk\n\nProse.\n\n## Low\n\nWhy these.\n\n${items}\n## High\n\n- \`x\` - y\n`;
const patterns = (text: string) => parseRiskFile(text).low.map((each) => each.pattern);
const rules = (text: string): Rules => {
	const { high, low, problems } = parseRiskFile(text);
	return { high, low, problems };
};
const covered = (read: Rules | null, paths: string[]) => covering(read, paths)?.map((each) => each.pattern) ?? null;

test("low paths cover a change when every path, both sides of a rename, falls under one", () => {
	const read = rules(file("- `docs/` - prose\n- `**/*.md` - prose\n- `src/x/**` - held high under it\n"));
	expect(covered(read, ["docs/a.txt", "src/b.md"])).toEqual(["docs/", "**/*.md"]);
	expect(covered(read, ["docs/a.txt", "src/b.ts"])).toBeNull();
	// A rename lists both sides, so a move out of a low path leaves it.
	expect(covered(read, ["src/a.ts", "docs/a.ts"])).toBeNull();
	// A file pattern names no directory whose name fits it.
	expect(covered(read, ["notes.md/run.ts"])).toBeNull();
	// The built-in plans path covers every repository, with or without a risk file.
	expect(covered(read, ["quest/a.txt", "docs/b.txt"])).toEqual(["quest/", "docs/"]);
	expect(covered(null, ["quest/a.md"])).toEqual(["quest/"]);
	expect(covered(null, ["docs/a.md"])).toBeNull();
	// Nothing lands on its own that touches the risk file, .github, a path held high, or changes nothing.
	expect(covered(read, ["docs/a.md", "RISK.md"])).toBeNull();
	expect(covered(rules(file("- `.github/` - x\n")), [".github/CODEOWNERS"])).toBeNull();
	expect(covered(rules(file("- `**` - x\n")), [".github/workflows/a\n.yml"])).toBeNull();
	expect(covered(rules(file("- `**` - x\n")), ["x/a.ts"])).toBeNull();
	expect(covered(read, [])).toBeNull();
});

test("a retired ## Automatic section grants nothing and keeps the file readable", () => {
	const text = "# Risk\n\n## Automatic\n\n- `docs` (`docs/**`) - prose\n";
	const parsed = parseRiskFile(text);
	expect(parsed.problems).toEqual([]);
	expect(parsed.retired).toHaveLength(1);
	expect(covered(rules(text), ["docs/a.md"])).toBeNull();
	expect(covered(rules(text), ["quest/a.md"])).toEqual(["quest/"]);
});

test("removing a low path drops its whole item, wrapped lines too, and leaves the rest of the file as it was", () => {
	const text = file("- `docs/` - prose\n  nothing runs\n- `test/` - tests\n");
	const edited = withoutLow(text, "docs/");
	expect(edited).toBe(file("- `test/` - tests\n"));
	expect(patterns(edited ?? "")).toEqual(["test/"]);
	expect(withoutLow(text, "test/")).toBe(file("- `docs/` - prose\n  nothing runs\n"));
	expect(withoutLow(text, "docs")).toBeNull();
	// A pattern listed only under another section, or the retired one, is not a low path.
	expect(withoutLow("## High\n\n- `docs/` - x\n", "docs/")).toBeNull();
	expect(withoutLow("## Automatic\n\n- `docs/` - x\n", "docs/")).toBeNull();
	// A heading indented as `parseRiskFile` still reads it.
	const indented = "  ## Low\n\n- `docs/` - x\n- `test/` - y\n";
	expect(patterns(indented)).toEqual(["docs/", "test/"]);
	expect(withoutLow(indented, "docs/")).toBe("  ## Low\n\n- `test/` - y\n");
});

test("removing a list's first item right under a paragraph leaves the next item a list item", () => {
	const text = "# Risk\n\n## Low\nWhy these.\n1. `docs/` - x\n2. `test/` - y\n";
	expect(patterns(text)).toEqual(["docs/", "test/"]);
	const edited = withoutLow(text, "docs/") ?? "";
	expect(edited).toBe("# Risk\n\n## Low\nWhy these.\n\n2. `test/` - y\n");
	expect(parseRiskFile(edited)).toMatchObject({ low: [{ pattern: "test/", reason: "y" }], problems: [] });
});

test("removing a low path drops every item the reader takes as it: a repeat, a numbered item, and extra spaces", () => {
	const text = file("1.  `docs/` - x\n2. `test/` - y\n3. `docs/` - z\n");
	const edited = withoutLow(text, "docs/");
	expect(edited).toBe(file("2. `test/` - y\n"));
	expect(parseRiskFile(edited ?? "")).toMatchObject({ low: [{ pattern: "test/", reason: "y" }], problems: [] });
});

test("a return's branch is a valid ref, the same for one pattern, and apart for patterns that slug alike", async () => {
	const sha = "0123456789abcdef0123456789abcdef01234567";
	const valid = /^risk\/return-[A-Za-z0-9_-][A-Za-z0-9._-]*-[0-9a-f]{8}-[0-9a-f]{12}$/;
	for (const pattern of ["**/*.md", "docs/", "..", "a..b/*", "~^:?[\\", "x.lock"]) {
		const branch = await returnBranch(pattern, sha);
		expect(branch).toMatch(/^risk\/return-[A-Za-z0-9._-]+$/);
		expect(branch).not.toMatch(/\.\.|\.lock$|-\.|\.-|\/\./);
	}
	expect(await returnBranch("docs/", sha)).toMatch(valid);
	expect(await returnBranch("docs/", sha)).toBe(await returnBranch("docs/", sha));
	expect(await returnBranch("docs/*", sha)).not.toBe(await returnBranch("docs/?", sha));
	expect(await returnBranch("docs/", sha)).toMatch(/^risk\/return-docs-[0-9a-f]{8}-0123456789ab$/);
});
