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
	fc.assert(
		fc.property(
			fc.constantFrom(...sections),
			fc.integer({ min: 1, max: 3 }),
			fc.integer({ min: 2, max: 4 }),
			(section, links, depth) => {
				const root = makeRepository(section, links, depth);
				const sources = Array.from({ length: links + 2 }, (_, index) => {
					const path =
						index < 2 ? `quest/${index === 0 ? "README.md" : "m0/README.md"}` : `quest/m0/link-${index - 2}.md`;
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
			},
		),
		{ seed: 5, numRuns: 30 },
	);
});
