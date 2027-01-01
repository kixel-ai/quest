import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@kixel-ai/quest-core/doc";
import { check } from "@kixel-ai/quest-core/rules";
import * as fc from "fast-check";
import { fixEdits } from "../src/quest/move";
import { initRepository, tempDir } from "./fixture";

const sections = ["Required", "Related"] as const;
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });

function makeRepository(section: (typeof sections)[number], links: number, depth: number): string {
	const root = tempDir();
	mkdirSync(join(root, "quest", "m0"), { recursive: true });
	writeFileSync(join(root, "quest", "README.md"), "# Quests\n\n## Goal\n\nRoot.\n");
	writeFileSync(join(root, "quest", "m0", "README.md"), "# M0\n\n## Goal\n\nMilestone.\n");
	const target = "quest/m0/deleted.md";
	writeFileSync(join(root, target), "# [S] Deleted\n\n## Goal\n\nDone.\n");
	for (let index = 0; index < links; index++) {
		writeFileSync(
			join(root, "quest", "m0", `link-${index}.md`),
			`# [S] Link ${index}\n\n## Goal\n\nWork.\n\n${"#".repeat(depth)} ${section}\n\n- [deleted](/${target})\n\n## Related\n\n- [context](https://example.com)\n`,
		);
	}
	initRepository(root);
	git(root, "add", "quest");
	git(root, "commit", "-qm", "baseline");
	git(root, "rm", "-q", target);
	git(root, "commit", "-qm", "finish deleted quest");
	return root;
}

test("quest check --fix removes deleted links on a real git history and is byte-idempotent", () => {
	const cases = sections.flatMap((section) =>
		Array.from({ length: 3 }, (_, offset) => offset + 1).flatMap((links) =>
			Array.from({ length: 3 }, (_, offset) => offset + 2).map((depth) => ({ section, links, depth })),
		),
	);
	for (const { section, links, depth } of cases) {
		const root = makeRepository(section, links, depth);
		const sources = Array.from({ length: links + 2 }, (_, index) => {
			const path = index < 2 ? `quest/${index === 0 ? "README.md" : "m0/README.md"}` : `quest/m0/link-${index - 2}.md`;
			return { path, text: readFileSync(join(root, path), "utf8") };
		});
		const before = new Set(
			check(
				sources.map(({ path, text }) => parse(path, text)),
				() => true,
			).map(({ path, line, message }) => `${path}:${line ?? ""}:${message}`),
		);
		const edited = fixEdits(root, sources, (path) => path !== "quest/m0/deleted.md");
		const after = sources.map(({ path, text }) => ({ path, text: edited.get(path) ?? text }));
		const afterKeys = new Set(
			check(
				after.map(({ path, text }) => parse(path, text)),
				() => true,
			).map(({ path, line, message }) => `${path}:${line ?? ""}:${message}`),
		);
		for (const key of afterKeys) expect(before.has(key)).toBe(true);
		const twice = fixEdits(root, after, (path) => path !== "quest/m0/deleted.md");
		expect(twice).toEqual(new Map());
		for (const source of after) expect(source.text).not.toContain("/quest/m0/deleted.md");
	}
});

test("quest check --fix reaches a fixpoint on consecutive and duplicate off-level headings", () => {
	const root = makeRepository("Required", 0, 2);
	const deleted = "quest/m0/deleted.md";
	const kept = "quest/m0/README.md";
	const present = (path: string) => path !== deleted;
	const heading = fc.record({
		name: fc.constantFrom("Required", "Related", "Related", "Plan"),
		depth: fc.integer({ min: 2, max: 4 }),
		entries: fc.uniqueArray(
			fc.constantFrom(`- [x](/${deleted})`, "- [x][gone]", "- [x][a\\]: b]", "- [site](https://example.com)"),
			{ minLength: 1, maxLength: 3 },
		),
	});
	// The kinds of finding a repair must never introduce, whatever it reveals in the content it promotes.
	const broken = (text: string) =>
		check([parse("quest/m0/one.md", text)], () => true)
			.map(({ message }) => /^(duplicate|'## \w+' is empty)/.exec(message)?.[0])
			.filter((kind) => kind !== undefined).length;
	fc.assert(
		fc.property(
			fc.array(heading, { minLength: 1, maxLength: 6 }),
			fc.boolean(),
			fc.boolean(),
			(headings, loose, crlf) => {
				const sections = headings.map(
					({ name, depth, entries }) => `${"#".repeat(depth)} ${name}\n\n${entries.join(loose ? "\n\n" : "\n")}\n`,
				);
				const definitions = `[gone]: /${deleted}\n[a\\]: b]: /${deleted}\n[kept]: /${kept}\n`;
				const lf = `# [S] One\n\n## Goal\n\n> ## Required\n\n${sections.join("\n")}\n${definitions}`;
				const text = crlf ? lf.replaceAll("\n", "\r\n") : lf;
				const once = fixEdits(root, [{ path: "quest/m0/one.md", text }], present).get("quest/m0/one.md") ?? text;
				expect(fixEdits(root, [{ path: "quest/m0/one.md", text: once }], present)).toEqual(new Map());
				expect(broken(once)).toBeLessThanOrEqual(broken(text));
				expect(parse("quest/m0/one.md", once).links.filter(({ target }) => target === `/${deleted}`)).toEqual([]);
			},
		),
		{ seed: 14, numRuns: 150 },
	);
});
