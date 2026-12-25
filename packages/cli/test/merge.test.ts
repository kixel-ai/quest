// `quest resolve`'s reading of `git merge-file`'s output, and what the core settles in it.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Chunk, resolveConflicts } from "@kixel-ai/quest-core";
import { resolveFile } from "../src/quest/resolve";
import { tempDir } from "./fixture";

/** A deterministic generator, so a failure reproduces from its seed. */
function random(seed: number): (n: number) => number {
	let state = seed >>> 0 || 1;
	return (n) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
}

/** Lines with none the core settles: blank, repeated, and CRLF ones, and git's own markers. */
const VOCABULARY = [
	...["", "", "a", "b", "c", "\r", "a\r", "- [x](/quest/x.md)"],
	...["<<<<<<< ours", "||||||| base", "=======", ">>>>>>> theirs", "=========", "=======\r"],
];

function text(next: (n: number) => number, lines: string[]): string {
	const body = lines.join("\n");
	// Most files end with a newline; some do not, which git merges as a different last line.
	return lines.length === 0 || next(4) === 0 ? body : `${body}\n`;
}

/** `base` with a few random insertions, deletions, and replacements. */
function edit(next: (n: number) => number, base: string[]): string[] {
	const out = [...base];
	const word = () => VOCABULARY[next(VOCABULARY.length)]!;
	for (let edits = next(4); edits > 0; edits--) {
		const at = next(out.length + 1);
		const op = next(3);
		if (op === 0) out.splice(at, 0, ...Array.from({ length: 1 + next(3) }, word));
		else out.splice(at, 1 + next(2), ...(op === 1 ? [] : [word()]));
	}
	return out;
}

describe("quest resolve", () => {
	test("writes git merge-file's own bytes and conflicts where it settles nothing, markers in the text included", () => {
		const dir = tempDir();
		const files = ["ours", "base", "theirs"].map((name) => join(dir, name));
		let conflicted = 0;
		for (let seed = 1; seed <= 100; seed++) {
			const next = random(seed);
			const base = Array.from({ length: next(20) }, () => VOCABULARY[next(VOCABULARY.length)]!);
			const texts = [text(next, edit(next, base)), text(next, base), text(next, edit(next, base))];
			for (const [i, file] of files.entries()) writeFileSync(file, texts[i]!);
			const labels = ["ours", "base", "theirs"].flatMap((label) => ["-L", label]);
			const git = spawnSync("git", ["merge-file", "-p", "--diff3", ...labels, ...files], { encoding: "utf8" });
			const conflicts = resolveFile(files[0]!, files[1]!, files[2]!, { diff3: true });
			expect(conflicts, `seed ${seed}`).toBe(git.status!);
			expect(readFileSync(files[0]!, "utf8"), `seed ${seed}`).toBe(git.stdout);
			if (conflicts > 0) conflicted++;
		}
		expect(conflicted).toBeGreaterThan(10);
		expect(conflicted).toBeLessThan(90);
	});
});

describe("resolveConflicts", () => {
	const item = (name: string) => `- [${name}](/quest/${name}.md)`;
	const settle = (before: string[], sides: string[][]) => {
		const [ours, base, theirs] = sides as [string[], string[], string[]];
		const merged: Chunk[] = [before, { ours, base, theirs, crlf: false }, [""]];
		const file = (lines: string[]) => [...before, ...lines, ""].join("\n");
		return resolveConflicts("quest/q.md", merged, { ours: file(ours), base: file(base), theirs: file(theirs) });
	};

	test("settles a link list, and leaves the same entries outside one", () => {
		const sides = [[item("a")], [item("a"), item("b")], [item("a"), item("b"), item("x")]];
		expect(settle(["# Q", "", "## Related", ""], sides)[1]).toEqual([item("a"), item("x")]);
		expect(settle(["# Q", "", "## Plan", ""], sides)[1]).toHaveProperty("ours");
	});

	test("takes different links from each side of a prose line, but none when the line may be a link list's", () => {
		const line = (a: string, b: string) => [`From [${a}](/quest/${a}.md) and [${b}](/quest/${b}.md).`];
		const sides = [line("x", "b"), line("a", "b"), line("a", "y")];
		expect(settle(["# Q", "", "## Plan", ""], sides)[1]).toEqual(line("x", "y"));
		// The same line also continues a Related entry, and nothing says which of the two conflicted.
		const twice = ["# Q", "", "## Related", "", item("r")];
		const merged: Chunk[] = [[], { ours: sides[0]!, base: sides[1]!, theirs: sides[2]!, crlf: false }, [""]];
		const file = (lines: string[]) => [...lines, "", ...twice, `  ${lines[0]}`, ""].join("\n");
		const plain = { ours: file(sides[0]!), base: file(sides[1]!), theirs: file(sides[2]!) };
		expect(resolveConflicts("quest/q.md", merged, plain)[1]).toEqual(line("x", "y"));
		const same = (lines: string[]) => [...lines, "", ...twice, lines[0], ""].join("\n");
		const doubled = { ours: same(sides[0]!), base: same(sides[1]!), theirs: same(sides[2]!) };
		expect(resolveConflicts("quest/q.md", merged, doubled)[1]).toHaveProperty("ours");
	});
});
