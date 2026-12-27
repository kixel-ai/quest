import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { trivialEdits } from "../src/review/trivial";
import { initRepository } from "./fixture";

/** A PR branch whose reviewed head holds `before`, asking of each later head whether its edits are trivial. */
function branch(before: Record<string, string>) {
	const repo = initRepository();
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
	const commit = (files: Record<string, string | null>) => {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, path)), { recursive: true });
			if (text === null) rmSync(join(repo, path));
			else writeFileSync(join(repo, path), text);
		}
		git("add", "-A");
		git("commit", "--quiet", "--allow-empty", "-m", "edit");
		return git("rev-parse", "HEAD");
	};
	const base = commit({ "base.txt": "base\n" });
	const reviewed = commit(before);
	const after = (files: Record<string, string | null>) => {
		git("reset", "--quiet", "--hard", reviewed);
		return trivialEdits(repo, reviewed, commit(files), base);
	};
	return { repo, base, reviewed, git, after };
}

const CODE = "// Adds two numbers here.\nexport const add = (a: number, b: number) => a + b;\n";

test("proves nothing changed, documentation, and prose comments trivial", () => {
	const { after } = branch({ "src/a.ts": CODE, "docs/guide.md": "Old.\n" });
	expect(after({})).toBe(true);
	expect(after({ "docs/guide.md": "New.\n", "README.md": "Hello.\n", "a/CHANGELOG.md": "New.\n" })).toBe(true);
	expect(after({ "src/a.ts": `\n// Sums both of its arguments.\n${CODE.split("\n")[1]}\n` })).toBe(true);
});

test("leaves agent instructions to a review, wherever they are", () => {
	const { after } = branch({ "docs/AGENTS.md": "Old.\n" });
	for (const path of [
		"docs/AGENTS.md",
		"docs/a/CLAUDE.md",
		"docs/GEMINI.md",
		"docs/REVIEW.md",
		"docs/VISION.md",
		"docs/SKILL.md",
		".codex/skills/a/rule.md",
		".gemini/rules/a.md",
		"packages/cli/assets/CONTEXT.md",
		"packages/cli/assets/context/rust.md",
		"packages/cli/assets/skills/plan.md",
	])
		expect(after({ [path]: "New.\n" }), path).toBe(false);
});

test("reads the same edits from a subdirectory", () => {
	const { after, repo, git, reviewed, base } = branch({ "src/a.ts": CODE });
	const below = () => trivialEdits(join(repo, "src"), reviewed, git("rev-parse", "HEAD"), base);
	expect(after({ "src/a.ts": `// @ts-ignore\n${CODE}` })).toBe(false);
	expect(below()).toBe(false);
	expect(after({ "src/a.ts": `// Adds them up again.\n${CODE}` })).toBe(true);
	expect(below()).toBe(true);
	// `diff.relative` would hide a change outside it.
	git("config", "diff.relative", "true");
	after({ "b.ts": CODE });
	expect(below()).toBe(false);
});

test("leaves whitespace inside code to a review, though git diff -w calls it empty", () => {
	const { after, repo, git, reviewed } = branch({
		"src/a.ts": 'export const x = "a b";\n',
		"a.py": "if x:\n    run()\n",
	});
	expect(after({ "src/a.ts": 'export const x = "ab";\n' })).toBe(false);
	expect(git("diff", "-w", reviewed, "HEAD")).toBe("");
	expect(after({ "a.py": "if x:\n  pass\nrun()\n" })).toBe(false);
	expect(repo).not.toBe("");
});

test("leaves comments tools read, and lines that only look like comments, to a review", () => {
	const { after } = branch({ "src/a.ts": CODE, "a.py": "x = 1\n", "run.sh": "true\n" });
	for (const comment of [
		"// @ts-ignore",
		"// @ts-expect-error the types are wrong",
		"// biome-ignore lint/suspicious/noExplicitAny: it is fine",
		"// eslint-disable-next-line no-console",
		"// eslint disable the next line",
		"// istanbul ignore next line",
		"// prettier-ignore",
		"//# sourceMappingURL=a.js.map",
		'/// <reference types="node" />',
		"/* a block comment here */",
		"// TODO",
	])
		expect([comment, after({ "src/a.ts": `${comment}\n${CODE}` })]).toEqual([comment, false]);
	expect(after({ "a.py": "x = 1  # type: ignore\n" })).toBe(false);
	expect(after({ "a.py": "# type: ignore\nx = 1\n" })).toBe(false);
	expect(after({ "run.sh": "# shellcheck disable=SC2086\ntrue\n" })).toBe(false);
	expect(after({ "run.sh": "#!/bin/false\ntrue\n" })).toBe(false);

	const text = branch({ "src/a.ts": "export const page = `\n// one two three\n`;\n" });
	expect(text.after({ "src/a.ts": "export const page = `\n// four five six\n`;\n" })).toBe(false);
	const governed = branch({ "src/a.ts": "// @ts-ignore\nexport const x: string = 1;\n" });
	expect(governed.after({ "src/a.ts": "// @ts-ignore\n// This one is wrong.\nexport const x: string = 1;\n" })).toBe(
		false,
	);
});

test("leaves code, rules, quests, data, modes, lockfiles, and workflows to a review", () => {
	const { after, base, reviewed, repo, git } = branch({ "src/a.ts": CODE, "test/fixtures/a.ts": CODE });
	expect(after({ "src/a.ts": CODE.replace("a + b", "a - b") })).toBe(false);
	expect(after({ "test/fixtures/a.ts": `// Three more words.\n${CODE}` })).toBe(false);
	for (const path of [
		"AGENTS.md",
		"CLAUDE.md",
		"CONTRIBUTING.md",
		"REVIEW.md",
		"VISION.md",
		"LICENSE",
		"LICENSE-MIT",
		"packages/cli/assets/README.md",
		"test/fixtures/a/README.md",
		"docs/templates/a.md",
		"quest/m0/README.md",
		".claude/skills/a/README.md",
		"bun.lock",
		".github/workflows/ci.yml",
		".github/actions/a/README.md",
	])
		expect([path, after({ [path]: "New.\n" })]).toEqual([path, false]);
	expect(trivialEdits(repo, "0".repeat(40), reviewed, base)).toBe(false);
	git("reset", "--quiet", "--hard", reviewed);
	git("update-index", "--chmod=+x", "src/a.ts");
	git("commit", "--quiet", "-m", "mode");
	expect(trivialEdits(repo, reviewed, git("rev-parse", "HEAD"), base)).toBe(false);
	if (process.platform !== "win32") {
		git("reset", "--quiet", "--hard", reviewed);
		symlinkSync("src/a.ts", join(repo, "README.md"));
		git("add", "-A");
		git("commit", "--quiet", "-m", "link");
		expect(trivialEdits(repo, reviewed, git("rev-parse", "HEAD"), base)).toBe(false);
	}

	// `ignore = all` hides a submodule's new commit from a plain diff.
	git("reset", "--quiet", "--hard", reviewed);
	writeFileSync(join(repo, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
	git("add", ".gitmodules");
	git("update-index", "--add", "--cacheinfo", `160000,${base},sub`);
	git("commit", "--quiet", "-m", "add submodule");
	const pinned = git("rev-parse", "HEAD");
	git("update-index", "--cacheinfo", `160000,${reviewed},sub`);
	git("commit", "--quiet", "-m", "bump submodule");
	expect(git("diff", "--raw", pinned, "HEAD")).toBe("");
	expect(trivialEdits(repo, pinned, git("rev-parse", "HEAD"), base)).toBe(false);

	// A PR that already changes a protected path is never covered, whatever the later edit.
	for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml"])
		expect([path, branch({ [path]: "x\n" }).after({ "README.md": "Hello.\n" })]).toEqual([path, false]);
});
