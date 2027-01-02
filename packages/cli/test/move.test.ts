// `quest mv` and `quest rm`: the core edits, and the CLI's git and claim handling.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { emptiedEpics, move, remove } from "@kixel-ai/quest-core/edit";
import { openPullRequests } from "@kixel-ai/quest-github/claims";
import { GitHub, type GitHubDependencies } from "@kixel-ai/quest-github/client";
import { main } from "../src/main";
import { EPIC_README, initRepository, M0_README, REFERENCE_WARNING, ROOT_README, Tree, TWO, tempDir } from "./fixture";

function git(dir: string, ...args: string[]): string {
	return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** `tree` as a git repository with everything committed. */
function committed(tree: Tree): Tree {
	initRepository(tree.path);
	git(tree.path, "add", "-A");
	git(tree.path, "commit", "-q", "-m", "init");
	return tree;
}

async function quest(tree: Tree, ...args: string[]) {
	let stdout = "";
	let stderr = "";
	const code = await main(["--root", tree.path, ...args], {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	});
	return { code, stdout, stderr };
}

/** Staged changes, as `git status --short` prints them. */
function staged(tree: Tree): string[] {
	return git(tree.path, "status", "--short").split("\n").filter(Boolean).sort();
}

describe("move", () => {
	test("rewrites inline and reference links, keeping fragments and encoding names and parentheses", () => {
		const text =
			"# [S] A\n\n## Goal\n\nSee [b](/quest/b.md#plan) and [ref][b].\n\n" +
			"## Related\n\n- [/quest/b.md](/quest/b.md)\n\n[b]: /quest/b.md\n";
		const moved = move([{ path: "quest/a.md", text }], [{ from: "quest/b.md", to: "quest/m1/new (name.md" }]);
		expect(moved.missed).toEqual([]);
		expect(moved.texts.get("quest/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nSee [b](/quest/m1/new%20%28name.md#plan) and [ref][b].\n\n" +
				"## Related\n\n- [/quest/b.md](/quest/m1/new%20%28name.md)\n\n[b]: /quest/m1/new%20%28name.md\n",
		);
	});

	test("moves an epic's documents as a prefix and keys them by their new path", () => {
		const moved = move(
			[
				{
					path: "quest/m0/next.md",
					text: "# [S] Next\n\n## Goal\n\nG.\n\n## Required\n\n- [E](/quest/m0/e/README.md)\n",
				},
				{ path: "quest/m0/e/README.md", text: "# E\n\n## Goal\n\nG.\n" },
				{ path: "quest/m0/e/a.md", text: "# [S] A\n\n## Goal\n\nG.\n" },
				{
					path: "quest/m0/e/b.md",
					text: "# [S] B\n\n## Goal\n\nG.\n\n## Required\n\n- [A](/quest/m0/e/a.md)\n",
				},
				{ path: "quest/m0/elsewhere.md", text: "# [S] X\n\n## Related\n\n- [E2](/quest/m0/e2.md)\n" },
			],
			[{ from: "quest/m0/e", to: "quest/m1/e" }],
		);
		expect([...moved.texts.keys()]).toEqual(["quest/m0/next.md", "quest/m1/e/b.md"]);
		expect(moved.texts.get("quest/m0/next.md")).toContain("- [E](/quest/m1/e/README.md)\n");
		expect(moved.texts.get("quest/m1/e/b.md")).toContain("- [A](/quest/m1/e/a.md)\n");
	});

	test("reports a link whose destination is not written as parsed", () => {
		const text = "# [S] A\n\n## Goal\n\n[b](/quest/b&#46;md)\n";
		const moved = move([{ path: "quest/a.md", text }], [{ from: "quest/b.md", to: "quest/c.md" }]);
		expect(moved.texts.size).toBe(0);
		expect(moved.missed).toEqual([{ path: "quest/a.md", line: 5, target: "/quest/b.md" }]);
	});

	test("rewrites a batch in one pass, across moved documents that link each other", () => {
		const moved = move(
			[
				{
					path: "quest/m0/a.md",
					text: "# [S] A\n\n## Related\n\n- [B](/quest/m0/b.md#goal)\n- [E](/quest/m0/e/x.md)\n",
				},
				{
					path: "quest/m0/b.md",
					text: "# [S] B\n\n## Related\n\n- [A](/quest/m0/a.md)\n\n[x](/quest/m0/a&#46;md)\n",
				},
				{ path: "quest/m0/e/x.md", text: "# [S] X\n\n## Related\n\n- [B](/quest/m0/b.md)\n" },
				{ path: "quest/m0/stay.md", text: "# [S] S\n\n## Related\n\n- [A](/quest/m0/a.md)\n" },
			],
			[
				{ from: "quest/m0/a.md", to: "quest/m1/a.md" },
				{ from: "quest/m0/b.md", to: "quest/m1/b.md" },
				{ from: "quest/m0/e", to: "quest/m1/e" },
			],
		);
		expect([...moved.texts.keys()]).toEqual(["quest/m1/a.md", "quest/m1/b.md", "quest/m1/e/x.md", "quest/m0/stay.md"]);
		expect(moved.texts.get("quest/m1/a.md")).toContain("- [B](/quest/m1/b.md#goal)\n- [E](/quest/m1/e/x.md)\n");
		expect(moved.texts.get("quest/m1/b.md")).toContain("- [A](/quest/m1/a.md)\n");
		expect(moved.texts.get("quest/m1/e/x.md")).toContain("- [B](/quest/m1/b.md)\n");
		expect(moved.texts.get("quest/m0/stay.md")).toContain("- [A](/quest/m1/a.md)\n");
		// A missed link names its document where the move puts it.
		expect(moved.missed).toEqual([{ path: "quest/m1/b.md", line: 7, target: "/quest/m0/a.md" }]);
	});
});

describe("emptiedEpics", () => {
	const quest = (title: string) => `# [S] ${title}\n\n## Goal\n\nG.\n`;
	const group = (title: string, extra = "") => `# ${title}\n\n## Goal\n\nG.\n${extra}`;
	const tree = (files: Record<string, string>) => Object.entries(files).map(([path, text]) => ({ path, text }));
	const empties = (sources: ReturnType<typeof tree>, removed: string[], edits = new Map<string, string>()) =>
		emptiedEpics(sources, edits, removed, (path) => sources.some((source) => source.path === path));

	test("cascades up unsized grouping READMEs, one carrying a Plan, and stops at the milestone", () => {
		const sources = tree({
			"quest/README.md": "# Quests\n\n## Goal\n\nG.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nG.\n",
			"quest/m0/outer/README.md": group("Outer", "\n## Plan\n\nShared decisions.\n"),
			"quest/m0/outer/inner/README.md": group("Inner"),
		});
		expect([...empties(sources, ["quest/m0/outer/inner/last.md"])].sort()).toEqual([
			"quest/m0/outer/README.md",
			"quest/m0/outer/inner/README.md",
		]);
		// A milestone or the root left empty stays.
		expect(empties(sources, ["quest/m0/x.md", "quest/y.md"]).size).toBe(0);
	});

	test("keeps an epic with a surviving or added child, a sized one, an obligation, or a malformed title", () => {
		const sources = tree({
			"quest/m0/kept/README.md": group("Kept"),
			"quest/m0/kept/new.md": quest("New"),
			"quest/m0/sized/README.md": "# [M] Sized\n\n## Goal\n\nThe epic's own final work.\n",
			"quest/m0/waits/README.md": group("Waits", "\n## Waiting\n\n- A person\n"),
			"quest/m0/needs/README.md": group("Needs", "\n## Required\n\n- [X](/quest/m0/x.md)\n"),
			"quest/m0/owns/README.md": group("Owns", "\n## Closes\n\n- [#1](https://github.com/o/r/issues/1)\n"),
			"quest/m0/bad/README.md": "# [Q] Bad\n\n## Goal\n\nG.\n",
			"quest/m0/untitled/README.md": "## Goal\n\nG.\n",
			"quest/m0/x.md": quest("X"),
		});
		const removed = ["kept", "sized", "waits", "needs", "owns", "bad", "untitled"].map((dir) => `quest/m0/${dir}/a.md`);
		expect(empties(sources, removed).size).toBe(0);
		// A parent keeps a sibling epic's subtree.
		const parent = tree({
			"quest/m0/p/README.md": group("P"),
			"quest/m0/p/one/README.md": group("One"),
			"quest/m0/p/two/README.md": group("Two"),
			"quest/m0/p/two/left.md": quest("Left"),
		});
		expect([...empties(parent, ["quest/m0/p/one/a.md"])]).toEqual(["quest/m0/p/one/README.md"]);
	});

	test("keeps a README `quest check` rejects for more than its unsized title, so the finding still surfaces", () => {
		const base = {
			"quest/README.md": "# Quests\n\n## Goal\n\nG.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nG.\n",
			"quest/m0/plain/README.md": group("Plain"),
		};
		const removed = ["quest/m0/plain/a.md", "quest/m0/odd/a.md"];
		// `has` sees only `## ` sections, so a misleveled wait or a broken link would vanish with its README.
		for (const odd of [
			group("Odd", "\n### Waiting\n\n- A maintainer approves the rollout\n"),
			group("Odd", "\nSee [gone](/quest/m0/gone.md).\n"),
		])
			expect([...empties(tree({ ...base, "quest/m0/odd/README.md": odd }), removed)]).toEqual([
				"quest/m0/plain/README.md",
			]);
	});

	test("judges obligations on the edited text, but malformation on the staged text an edit corrected too", () => {
		const base = {
			"quest/README.md": "# Quests\n\n## Goal\n\nG.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nG.\n",
		};
		const removed = ["quest/m0/odd/a.md"];
		// `quest check --fix` promotes the misleveled `### Plan`, yet the staged README stays for `quest check`.
		const misleveled = tree({ ...base, "quest/m0/odd/README.md": group("Odd", "\n### Plan\n\nShared.\n") });
		const promoted = new Map([["quest/m0/odd/README.md", group("Odd", "\n## Plan\n\nShared.\n")]]);
		expect(empties(misleveled, removed, promoted).size).toBe(0);
		// An edit dropping the last link to a removed quest frees it, as the link itself was the only finding.
		const linked = tree({
			...base,
			"quest/m0/odd/README.md": group("Odd", "\n## Required\n\n- [A](/quest/m0/odd/a.md)\n"),
		});
		expect(empties(linked, removed).size).toBe(0);
		expect([...empties(linked, removed, new Map([["quest/m0/odd/README.md", group("Odd")]]))]).toEqual([
			"quest/m0/odd/README.md",
		]);
	});
});

describe("remove", () => {
	const gone = (path: string) => path === "quest/b.md";

	test("drops entries, and a section left empty with its heading", () => {
		const text =
			"# [S] A\n\n## Goal\n\nG.\n\n## Required\n\n- [B](/quest/b.md) - first\n\n" +
			"## Related\n\n- [C](/quest/c.md)\n- [B](/quest/b.md)\n  wrapped\n- [D](/quest/d.md)\n";
		expect(remove([{ path: "quest/a.md", text }], gone).get("quest/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [C](/quest/c.md)\n- [D](/quest/d.md)\n",
		);
	});

	test("keeps one blank line in a loose list and at the end of the file", () => {
		const loose =
			"# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [C](/quest/c.md)\n\n- [B](/quest/b.md)\n\n- [D](/quest/d.md)\n";
		expect(remove([{ path: "quest/a.md", text: loose }], gone).get("quest/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [C](/quest/c.md)\n\n- [D](/quest/d.md)\n",
		);
		const last = "# [S] A\n\n## Goal\n\nG.\n\n## Required\n\n- [B](/quest/b.md)\n";
		expect(remove([{ path: "quest/a.md", text: last }], gone).get("quest/a.md")).toBe("# [S] A\n\n## Goal\n\nG.\n");
	});

	test("unlinks prose and other sections' entries, keeping sections with other content", () => {
		const text =
			"# [S] A\n\n## Goal\n\nAfter [B](/quest/b.md).\n\n- [B](/quest/b.md) in a goal list\n\n" +
			"## Related\n\nContext.\n\n- [B](/quest/b.md)\n";
		expect(remove([{ path: "quest/a.md", text }], gone).get("quest/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nAfter B.\n\n- B in a goal list\n\n## Related\n\nContext.\n",
		);
	});

	test("unlinks a deleted quest's prose links as written, and leaves other links for the check", () => {
		const text =
			"# [S] A\n\n## Goal\n\nSee [**the** `b` quest](/quest/b.md#plan), [b][ref], [](/quest/b.md), " +
			"[typo](/quest/typo.md), and [C](/quest/c.md).\n\n[ref]: /quest/b.md\n";
		expect(remove([{ path: "quest/a.md", text }], gone).get("quest/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nSee **the** `b` quest, b, , [typo](/quest/typo.md), and [C](/quest/c.md).\n\n" +
				"[ref]: /quest/b.md\n",
		);
		expect(remove([{ path: "quest/a.md", text: "# [S] A\n\n## Goal\n\n[Typo](/quest/typo.md).\n" }], gone).size).toBe(
			0,
		);
	});
	test("drops links to finished milestones until nothing changes", () => {
		const sources = [
			{ path: "quest/README.md", text: "# Quests\n\n## Goal\n\nG.\n" },
			// m0 finishes once b goes, which finishes m1, which only waited on m0.
			{ path: "quest/m0/README.md", text: "# M0\n\n## Goal\n\nG.\n\n## Required\n\n- [B](/quest/b.md)\n" },
			{
				path: "quest/m1/README.md",
				text: "# M1\n\n## Goal\n\nG.\n\n## Required\n\n- [M0](/quest/m0/README.md)\n",
			},
			{ path: "quest/b.md", text: "# [S] B\n\n## Goal\n\nG.\n" },
			{
				path: "quest/a.md",
				text:
					"# [S] A\n\n## Goal\n\nG.\n\n## Required\n\n- [M1](/quest/m1/README.md)\n- [M2](/quest/m2/README.md)\n\n" +
					"## Related\n\n- [M0](/quest/m0/README.md)\n",
			},
			// m2 was already finished, so the link to it was already stale.
			{ path: "quest/m2/README.md", text: "# M2\n\n## Goal\n\nG.\n" },
		];
		const texts = remove(sources, gone);
		expect([...texts.keys()].sort()).toEqual(["quest/a.md", "quest/m0/README.md", "quest/m1/README.md"]);
		expect(texts.get("quest/m0/README.md")).toBe("# M0\n\n## Goal\n\nG.\n");
		expect(texts.get("quest/m1/README.md")).toBe("# M1\n\n## Goal\n\nG.\n");
		expect(texts.get("quest/a.md")).toBe("# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [M0](/quest/m0/README.md)\n");
	});

	// An epic waits for everything in its directory, so its links to those quests
	// are the child lists this format retired. A sibling's link is a real blocker,
	// and a link to no quest is a mistake for the check to report.
	test("drops an epic's Required links to quests it holds, at any depth", () => {
		const readme =
			"# Epic\n\n## Goal\n\nG.\n\n## Required\n\n- [A](/quest/m0/epic/a.md)\n" +
			"- [Outside](/quest/m0/outside.md)\n- [Deep](/quest/m0/epic/sub/deep.md)\n- [Typo](/quest/m0/epic/typo.md)\n\n" +
			"## Related\n\n- [A](/quest/m0/epic/a.md)\n";
		const sibling = "# [S] B\n\n## Goal\n\nG.\n\n## Required\n\n- [A](/quest/m0/epic/a.md)\n";
		const quest = (title: string) => `# [S] ${title}\n\n## Goal\n\nG.\n`;
		const texts = remove(
			[
				{ path: "quest/m0/epic/README.md", text: readme },
				{ path: "quest/m0/epic/a.md", text: quest("A") },
				{ path: "quest/m0/epic/b.md", text: sibling },
				{ path: "quest/m0/epic/sub/deep.md", text: quest("Deep") },
			],
			() => false,
		);
		expect([...texts.keys()]).toEqual(["quest/m0/epic/README.md"]);
		expect(texts.get("quest/m0/epic/README.md")).toBe(
			"# Epic\n\n## Goal\n\nG.\n\n## Required\n\n- [Outside](/quest/m0/outside.md)\n- [Typo](/quest/m0/epic/typo.md)\n\n" +
				"## Related\n\n- [A](/quest/m0/epic/a.md)\n",
		);
	});
});

describe("quest mv", () => {
	test("moves a quest, rewrites its links, and stages the change", async () => {
		const tree = Tree.committed();
		const out = await quest(tree, "mv", "/quest/m0/epic/one.md", "quest/m0/epic/first.md");
		expect(out).toEqual({
			code: 0,
			stdout: "R quest/m0/epic/one.md -> quest/m0/epic/first.md\nM quest/m0/epic/two.md\n",
			stderr: "quest: no origin remote, so claims were not checked\n",
		});
		expect(tree.read("quest/m0/epic/two.md")).toContain("- [One](/quest/m0/epic/first.md) - must finish first");
		expect(staged(tree)).toEqual(["M  quest/m0/epic/two.md", "R  quest/m0/epic/one.md -> quest/m0/epic/first.md"]);
		tree.accepts();
	});

	test("rewrites an untracked draft's link without staging the draft", async () => {
		const tree = Tree.committed();
		tree.write("quest/m0/draft.md", "# [S] Draft\n\n## Goal\n\nG.\n\n## Related\n\n- [One](/quest/m0/epic/one.md)\n");
		const out = await quest(tree, "mv", "quest/m0/epic/one.md", "quest/m0/epic/first.md");
		expect(out.code).toBe(0);
		expect(tree.read("quest/m0/draft.md")).toContain("- [One](/quest/m0/epic/first.md)");
		expect(staged(tree)).toEqual([
			"?? quest/m0/draft.md",
			"M  quest/m0/epic/two.md",
			"R  quest/m0/epic/one.md -> quest/m0/epic/first.md",
		]);
	});

	test("moves an epic into a new directory", async () => {
		const tree = Tree.committed();
		const out = await quest(tree, "mv", "quest/m0/epic", "quest/m1/later/epic");
		expect(out.stdout).toBe("R quest/m0/epic -> quest/m1/later/epic\nM quest/m1/later/epic/two.md\n");
		expect(tree.read("quest/m1/later/epic/two.md")).toContain("- [One](/quest/m1/later/epic/one.md)");
		// The epic left m0 for a directory with no README, which check reports rather than mv guessing.
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("quest/m1/later/epic/README.md: sits in quest/m1/later, which has no README.md");
	});

	test("reports mentions in untracked files but not ignored ones", async () => {
		const tree = committed(Tree.baseline().write(".gitignore", "ignored.md\n"));
		tree.write("draft.md", "See quest/m0/epic/one.md.\n").write("ignored.md", "See quest/m0/epic/one.md.\n");
		const out = await quest(tree, "mv", "quest/m0/epic/one.md", "quest/m0/epic/first.md");
		expect(out.code).toBe(0);
		expect(out.stderr).toBe(
			"quest: no origin remote, so claims were not checked\n" +
				"quest: draft.md:1: mentions quest/m0/epic/one.md; update it by hand\n",
		);
	});

	test("reports mentions of a moved epic's directory but not of its siblings", async () => {
		const tree = Tree.baseline().write(
			"notes.md",
			"See quest/m0/epic.\nRun `quest rm -r quest/m0/epic` first.\nNot quest/m0/epic-2 or quest/m0/epic.md.\n",
		);
		committed(tree);
		const out = await quest(tree, "mv", "quest/m0/epic", "quest/m0/feature");
		expect(out.code).toBe(0);
		expect(out.stderr).toBe(
			"quest: no origin remote, so claims were not checked\n" +
				"quest: notes.md:1: mentions quest/m0/epic; update it by hand\n" +
				"quest: notes.md:2: mentions quest/m0/epic; update it by hand\n",
		);
	});

	test("refuses the root epic and milestones", async () => {
		const tree = Tree.baseline().write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n");
		committed(tree);
		for (const path of ["quest", "quest/README.md", "quest/m0", "quest/m0/README.md"]) {
			const out = await quest(tree, "mv", path, "quest/m1/old");
			expect(out.code).toBe(3);
			expect(out.stderr).toBe(`quest: ${path} is permanent; the root epic and milestones never move\n`);
		}
		expect(staged(tree)).toEqual([]);
	});

	test("moves several quests and an epic into a directory in one batch", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n")
				.write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [B](/quest/m0/b.md#goal)\n")
				.write("quest/m0/b.md", "# [S] B\n\n## Goal\n\nG.\n\n## Related\n\n- [One](/quest/m0/epic/one.md)\n")
				.write("quest/m0/stay.md", "# [S] Stay\n\n## Goal\n\nG.\n\n## Related\n\n- [A](/quest/m0/a.md)\n")
				.write("notes.md", "See quest/m0/a.md and quest/m0/epic.\n"),
		);
		const out = await quest(tree, "mv", "quest/m0/a.md", "/quest/m0/b.md", "quest/m0/epic", "quest/m1");
		expect(out.code).toBe(0);
		expect(out.stdout).toBe(
			"R quest/m0/a.md -> quest/m1/a.md\nR quest/m0/b.md -> quest/m1/b.md\nR quest/m0/epic -> quest/m1/epic\n" +
				"M quest/m0/stay.md\nM quest/m1/a.md\nM quest/m1/b.md\nM quest/m1/epic/two.md\n",
		);
		expect(out.stderr).toBe(
			"quest: no origin remote, so claims were not checked\n" +
				"quest: notes.md:1: mentions quest/m0/a.md; update it by hand\n" +
				"quest: notes.md:1: mentions quest/m0/epic; update it by hand\n",
		);
		expect(tree.read("quest/m1/a.md")).toContain("- [B](/quest/m1/b.md#goal)");
		expect(tree.read("quest/m1/b.md")).toContain("- [One](/quest/m1/epic/one.md)");
		expect(tree.read("quest/m0/stay.md")).toContain("- [A](/quest/m1/a.md)");
		expect(staged(tree)).toContain("M  quest/m0/stay.md");
		expect(staged(tree)).toContain("R  quest/m0/epic/README.md -> quest/m1/epic/README.md");
		tree.accepts();
	});

	test("moves a single source into an existing directory, and renames it otherwise", async () => {
		const tree = committed(Tree.baseline().write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n"));
		const into = await quest(tree, "mv", "quest/m0/a.md", "quest/m0/epic");
		expect(into.stdout).toBe("R quest/m0/a.md -> quest/m0/epic/a.md\n");
		const renamed = await quest(tree, "mv", "quest/m0/epic/a.md", "quest/m0/epic/b.md");
		expect(renamed.stdout).toBe("R quest/m0/epic/a.md -> quest/m0/epic/b.md\n");
		tree.accepts();
	});

	test("moves into the root epic, keeping the quest under quest/", async () => {
		const tree = committed(Tree.baseline().write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n"));
		const out = await quest(tree, "mv", "quest/m0/a.md", "quest");
		expect(out.stdout).toBe("R quest/m0/a.md -> quest/a.md\n");
	});

	test("drops Required links a batch puts inside the requiring epic", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n")
				.write("quest/m0/b.md", "# [S] B\n\n## Goal\n\nG.\n\n## Required\n\n- [A](/quest/m0/a.md)\n")
				.write(
					"quest/m0/epic/README.md",
					`${EPIC_README.trimEnd()}\n\n## Required\n\n- [A](/quest/m0/a.md)\n- [B](/quest/m0/b.md)\n`,
				),
		);
		const out = await quest(tree, "mv", "quest/m0/a.md", "quest/m0/b.md", "quest/m0/epic");
		expect(out.code).toBe(0);
		expect(tree.read("quest/m0/epic/README.md")).not.toContain("## Required");
		expect(tree.read("quest/m0/epic/b.md")).toContain("- [A](/quest/m0/epic/a.md)");
		tree.accepts();
	});

	test("looks up the claims of every moved quest at once", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n")
				.write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n"),
		);
		const remote = initRepository(undefined, { bare: true });
		git(tree.path, "remote", "add", "origin", remote);
		git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/quest/m0/epic/two");
		const out = await quest(tree, "mv", "quest/m0/a.md", "quest/m0/epic", "quest/m1");
		expect(out.code).toBe(3);
		expect(out.stderr.split("only its branches were checked").length).toBe(2);
		expect(out.stderr).toContain("quest: refusing to move claimed quests: quest/m0/epic/two;");
		// The claimed descendant comes last, yet the earlier quest stays put too.
		expect(existsSync(join(tree.path, "quest/m0/a.md"))).toBe(true);
		expect(staged(tree)).toEqual([]);
	});

	test("refuses the whole batch over its last entry, changing nothing", async () => {
		const cases: [string[], string][] = [
			[["quest/m0/a.md", "quest/m0/missing.md", "quest/m1"], "quest/m0/missing.md does not exist"],
			[["quest/m0/a.md", "quest/m0/taken.md", "quest/m1"], "quest/m1/taken.md already exists"],
			[["quest/m0/epic", "quest/m0/epic/one.md", "quest/m1"], "quest/m0/epic and quest/m0/epic/one.md overlap"],
			[["quest/m0/a.md", "quest/m2/a.md", "quest/m1"], "would both move to quest/m1/a.md"],
			[["quest/m0/a.md", "quest/m0/taken.md", "quest/m0/b.md"], "quest/m0/b.md must be an existing directory"],
			[["quest/m0/a.md", "quest/m0/epic", "quest/m0/epic"], "cannot move quest/m0/epic inside itself"],
			[["quest/m0/a.md", "quest/m0/draft.md", "quest/m1"], "quest/m0/draft.md is not tracked by git"],
			[
				["quest/m0/a.md", "quest/m0/taken.md/x.md"],
				"quest/m0/taken.md/x.md cannot be created: quest/m0/taken.md is a file",
			],
		];
		const tree = committed(
			Tree.baseline()
				.write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n")
				.write("quest/m1/taken.md", "# [S] T\n\n## Goal\n\nG.\n")
				.write("quest/m0/taken.md", "# [S] T\n\n## Goal\n\nG.\n")
				.write("quest/m2/README.md", "# M2\n\n## Goal\n\nNext.\n")
				.write("quest/m2/a.md", "# [S] A2\n\n## Goal\n\nG.\n")
				.write("quest/m0/a.md", "# [S] A\n\n## Goal\n\nG.\n\n## Related\n\n- [One](/quest/m0/epic/one.md)\n"),
		);
		tree.write("quest/m0/draft.md", "# [S] Draft\n\n## Goal\n\nG.\n");
		const before = tree.read("quest/m0/a.md");
		for (const [args, message] of cases) {
			const out = await quest(tree, "mv", ...args);
			expect(out.code).toBe(2);
			expect(out.stderr).toContain(message);
			expect(staged(tree)).toEqual(["?? quest/m0/draft.md"]);
			expect(tree.read("quest/m0/a.md")).toBe(before);
		}
	});

	test("fails outside a git work tree", async () => {
		const out = await quest(Tree.baseline(), "mv", "quest/m0/epic/one.md", "quest/m0/epic/first.md");
		expect(out.code).toBe(2);
		expect(out.stderr).toContain("is not in a git work tree");
	});
});

describe("quest rm", () => {
	test("deletes a quest listed under several Required and Related sections", async () => {
		const tree = Tree.baseline().write(
			"quest/m0/epic/three.md",
			"# [S] Three\n\n## Goal\n\nMore.\n\n## Required\n\n- [Two](/quest/m0/epic/two.md)\n- [One](/quest/m0/epic/one.md)\n\n" +
				"## Related\n\n- [One](/quest/m0/epic/one.md) - similar\n",
		);
		committed(tree);
		const out = await quest(tree, "rm", "quest/m0/epic/one.md");
		expect(out).toEqual({
			code: 0,
			stdout: "D quest/m0/epic/one.md\nM quest/m0/epic/three.md\nM quest/m0/epic/two.md\n",
			stderr: "",
		});
		expect(tree.read("quest/m0/epic/two.md")).toBe("# [S] Two\n\n## Goal\n\nAnother quest.\n");
		expect(tree.read("quest/m0/epic/three.md")).toBe(
			"# [S] Three\n\n## Goal\n\nMore.\n\n## Required\n\n- [Two](/quest/m0/epic/two.md)\n",
		);
		expect(staged(tree)).toContain("D  quest/m0/epic/one.md");
		tree.accepts();
	});

	test("refuses an epic that holds quests without -r, by directory or README", async () => {
		const tree = Tree.committed();
		for (const path of ["quest/m0/epic", "quest/m0/epic/README.md"]) {
			const out = await quest(tree, "rm", path);
			expect(out.code).toBe(2);
			expect(out.stderr).toBe(`quest: ${path} is an epic holding 3 quest documents; pass -r to remove them all\n`);
		}
		expect(staged(tree)).toEqual([]);
	});

	test("removes only an epic's quest documents, keeping and naming the files beside them", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/solo/README.md", "# [S] Solo\n\n## Goal\n\nAlone.\n")
				.write("quest/m0/solo/design.txt", "Sketches.\n"),
		);
		const out = await quest(tree, "rm", "quest/m0/solo");
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("D quest/m0/solo/README.md\n");
		expect(out.stderr).toContain("quest/m0/solo/design.txt is not a quest document, so rm kept it");
		expect(existsSync(join(tree.path, "quest/m0/solo/design.txt"))).toBe(true);
		expect(staged(tree)).toEqual(["D  quest/m0/solo/README.md"]);
	});

	test("keeps and names an epic's untracked drafts, removing only the quests git tracks", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/solo/README.md", "# [S] Solo\n\n## Goal\n\nAlone.\n")
				.write("quest/m0/solo/done.md", "# [S] Done\n\n## Goal\n\nCommitted.\n"),
		);
		const draft =
			"# [S] Draft\n\n## Goal\n\nNot added yet.\n\n## Required\n\n- [Done](/quest/m0/solo/done.md) - used by the draft.\n";
		tree.write("quest/m0/solo/draft.md", draft);
		const out = await quest(tree, "rm", "-r", "quest/m0/solo");
		// The kept draft now sits in a directory without a README, a finding the user resolves.
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("D quest/m0/solo/README.md\nD quest/m0/solo/done.md\nM quest/m0/solo/draft.md\n");
		expect(out.stderr).toContain("quest/m0/solo/draft.md: sits in quest/m0/solo, which has no README.md");
		expect(out.stderr).toContain("quest/m0/solo/draft.md is an untracked draft, so rm kept it");
		// Its link to the removed quest goes, as a tracked quest's would, but it stays unstaged.
		expect(tree.read("quest/m0/solo/draft.md")).toBe("# [S] Draft\n\n## Goal\n\nNot added yet.\n");
		expect(staged(tree)).toEqual(["?? quest/m0/solo/", "D  quest/m0/solo/README.md", "D  quest/m0/solo/done.md"]);
	});

	test("removes an epic through its README by what git tracks, a quest deleted on disk included", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/solo/README.md", "# [S] Solo\n\n## Goal\n\nAlone.\n")
				.write("quest/m0/solo/gone.md", "# [S] Gone\n\n## Goal\n\nDeleted in the editor.\n"),
		);
		rmSync(join(tree.path, "quest/m0/solo/gone.md"));
		const refused = await quest(tree, "rm", "quest/m0/solo/README.md");
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("is an epic holding 2 quest documents; pass -r");
		const out = await quest(tree, "rm", "-r", "quest/m0/solo/README.md");
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("D quest/m0/solo/README.md\nD quest/m0/solo/gone.md\n");
		expect(staged(tree)).toEqual(["D  quest/m0/solo/README.md", "D  quest/m0/solo/gone.md"]);
	});

	test("refuses to remove a single untracked quest, leaving it in place", async () => {
		const tree = Tree.committed();
		tree.write("quest/m0/draft.md", "# [S] Draft\n\n## Goal\n\nNot added yet.\n");
		const out = await quest(tree, "rm", "quest/m0/draft.md");
		expect(out.code).toBe(2);
		expect(out.stderr).toBe("quest: quest/m0/draft.md is an untracked draft; delete it by hand if it should go\n");
		expect(existsSync(join(tree.path, "quest/m0/draft.md"))).toBe(true);
	});

	test("treats a quest's file name literally, never as a pattern matching its siblings", async () => {
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/epic/[ab].md", "# [S] Brackets\n\n## Goal\n\nLiteral.\n")
				.write("quest/m0/epic/a.md", "# [S] A\n\n## Goal\n\nA sibling the pattern matches.\n"),
		);
		const out = await quest(tree, "rm", "quest/m0/epic/[ab].md");
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("D quest/m0/epic/[ab].md\n");
		expect(staged(tree)).toEqual(["D  quest/m0/epic/[ab].md"]);
		expect(existsSync(join(tree.path, "quest/m0/epic/a.md"))).toBe(true);
	});

	test("refuses the root epic", async () => {
		const tree = Tree.committed();
		for (const path of ["quest", "quest/README.md"]) {
			expect((await quest(tree, "rm", "-r", path)).stderr).toBe(
				`quest: ${path} is permanent; the root epic is never removed\n`,
			);
		}
		expect(staged(tree)).toEqual([]);
	});

	test("refuses a milestone that holds other quests, even with -r, tracked or untracked", async () => {
		const tree = Tree.committed();
		for (const args of [["quest/m0"], ["-r", "quest/m0"], ["quest/m0/README.md"], ["-r", "quest/m0/README.md"]]) {
			const path = args.at(-1)!;
			expect(await quest(tree, "rm", ...args)).toEqual({
				code: 3,
				stdout: "",
				stderr: `quest: ${path} is a milestone holding 3 other quest documents; move or remove them before removing it\n`,
			});
		}
		tree.write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n");
		git(tree.path, "add", "quest/m1/README.md");
		git(tree.path, "commit", "-q", "-m", "m1");
		tree.write("quest/m1/draft.md", "# [S] Draft\n\n## Goal\n\nNot added yet.\n");
		expect((await quest(tree, "rm", "quest/m1")).stderr).toContain(
			"quest/m1 is a milestone holding 1 other quest documents",
		);
		expect(staged(tree)).toEqual(["?? quest/m1/draft.md"]);
		// A milestone README deleted in the editor but still tracked keeps the guard.
		rmSync(join(tree.path, "quest/m1/README.md"));
		expect((await quest(tree, "rm", "-r", "quest/m1")).stderr).toContain(
			"quest/m1 is a milestone holding 1 other quest documents",
		);
	});

	test("removes an empty milestone, m0 included, and the links to it", async () => {
		for (const path of ["quest/m0", "quest/m0/README.md"]) {
			const tree = committed(
				new Tree()
					.write("quest/README.md", ROOT_README)
					.write("quest/m0/README.md", "# M0\n\n## Goal\n\nFirst.\n\n## Scheduled\n\n- 2030-01-01 - later\n")
					.write("quest/m0/notes.txt", "See quest/m0/README.md.\n")
					.write("quest/m1/README.md", "# M1\n\n## Goal\n\nNext.\n")
					.write(
						"quest/m1/later.md",
						"# [S] Later\n\n## Goal\n\nAfter m0.\n\n## Required\n\n- [M0](/quest/m0/README.md)\n",
					),
			);
			const out = await quest(tree, "rm", path);
			expect(out).toEqual({
				code: 0,
				stdout: "D quest/m0/README.md\nM quest/m1/later.md\n",
				stderr:
					"quest: no origin remote, so claims were not checked\n" +
					"quest: quest/m0/notes.txt is not a quest document, so rm kept it; delete it with git rm if it should go too\n" +
					"quest: quest/m0/notes.txt:1: mentions quest/m0; update it by hand\n",
			});
			expect(tree.read("quest/m1/later.md")).toBe("# [S] Later\n\n## Goal\n\nAfter m0.\n");
			expect(staged(tree)).toEqual(["D  quest/m0/README.md", "M  quest/m1/later.md"]);
		}
	});

	test("refuses a claimed milestone", async () => {
		const tree = committed(
			new Tree().write("quest/README.md", ROOT_README).write("quest/backlog/README.md", M0_README),
		);
		const remote = initRepository(undefined, { bare: true });
		git(tree.path, "remote", "add", "origin", remote);
		git(tree.path, "push", "-q", "origin", "HEAD:refs/heads/quest/backlog/README");
		const out = await quest(tree, "rm", "quest/backlog");
		expect(out.code).toBe(3);
		expect(out.stderr).toContain("quest: refusing to remove claimed milestone: quest/backlog/README;");
		expect(existsSync(join(tree.path, "quest/backlog/README.md"))).toBe(true);
		expect(staged(tree)).toEqual([]);
	});

	test("refuses a directory that holds no quest documents", async () => {
		const tree = committed(Tree.baseline().write("quest/m0/research/AGENTS.md", "Notes.\n"));
		const out = await quest(tree, "rm", "-r", "quest/m0/research");
		expect(out).toEqual({ code: 2, stdout: "", stderr: "quest: quest/m0/research holds no quest documents\n" });
		expect(existsSync(join(tree.path, "quest/m0/research/AGENTS.md"))).toBe(true);
		expect(staged(tree)).toEqual([]);
	});

	test("unlinks a prose link, and reports a plain mention it does not edit", async () => {
		const tree = Tree.baseline().append(
			"quest/m0/epic/two.md",
			"\n## Plan\n\nReuse [one](/quest/m0/epic/one.md), as quest/m0/epic/one.md said.\n",
		);
		committed(tree);
		const out = await quest(tree, "rm", "quest/m0/epic/one.md");
		expect(out.code).toBe(0);
		expect(tree.read("quest/m0/epic/two.md")).toContain("\nReuse one, as quest/m0/epic/one.md said.\n");
		expect(out.stderr).toContain("quest: quest/m0/epic/two.md:9: mentions quest/m0/epic/one.md; update it by hand\n");
		expect(out.stderr).not.toContain("link does not resolve");
	});
});

describe("quest check --fix", () => {
	const THREE =
		"# [S] Three\n\n## Goal\n\nMore.\n\n## Required\n\n- [One](/quest/m0/epic/one.md)\n\n" +
		"## Related\n\n- [Two](/quest/m0/epic/two.md) - similar\n- [One](/quest/m0/epic/one.md) - similar\n";

	/**
	 * A feature branch that adds quest three linking one and two, while main makes `change`;
	 * returns the tree checked out on the feature branch, before any merge. Checking out the
	 * feature branch writes quest three with CRLF where core.autocrlf is set, as on Windows runners.
	 */
	async function diverged(change: (tree: Tree) => Promise<void> | void): Promise<Tree> {
		const tree = Tree.committed();
		git(tree.path, "checkout", "-q", "-b", "feature");
		tree.write("quest/m0/epic/three.md", THREE);
		git(tree.path, "add", "-A");
		git(tree.path, "commit", "-q", "-m", "three");
		git(tree.path, "checkout", "-q", "main");
		await change(tree);
		git(tree.path, "commit", "-q", "-am", "main");
		git(tree.path, "checkout", "-q", "feature");
		return tree;
	}

	for (const commit of [true, false]) {
		test(`drops list links to a quest the merged base finished${commit ? "" : ", during the merge"}`, async () => {
			const tree = await diverged(async (tree) => {
				expect((await quest(tree, "rm", "quest/m0/epic/one.md")).code).toBe(0);
			});
			git(tree.path, "merge", "-q", "--no-ff", ...(commit ? ["-m", "merge"] : ["--no-commit"]), "main");
			expect((await quest(tree, "check")).code).toBe(1);

			const out = await quest(tree, "check", "--fix");
			expect(out).toEqual({
				code: 0,
				stdout: "M quest/m0/epic/three.md\nquest: 5 documents ok\n",
				stderr: REFERENCE_WARNING,
			});
			expect(tree.read("quest/m0/epic/three.md").replaceAll("\r\n", "\n")).toBe(
				"# [S] Three\n\n## Goal\n\nMore.\n\n## Related\n\n- [Two](/quest/m0/epic/two.md) - similar\n",
			);
			// The edit is left for the merge's author to stage.
			expect(git(tree.path, "diff", "--name-only")).toBe("quest/m0/epic/three.md\n");
			expect(await quest(tree, "check", "--fix")).toEqual({
				code: 0,
				stdout: "quest: 5 documents ok\n",
				stderr: REFERENCE_WARNING,
			});
		});
	}

	test("promotes a section heading below ## that only its own content follows", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/two.md", "\n### Waiting\n\n- Maintainer: pick the name\n");

		expect(await quest(tree, "check", "--fix")).toEqual({
			code: 0,
			stdout: "M quest/m0/epic/two.md\nquest: 5 documents ok\n",
			stderr: REFERENCE_WARNING,
		});
		expect(tree.read("quest/m0/epic/two.md")).toBe(`${TWO}\n## Waiting\n\n- Maintainer: pick the name\n`);
	});

	test("leaves a misleveled heading for the check when text follows it or its section exists", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/one.md", "\n### Waiting\n\n- Maintainer: pick the name\n\n### Notes\n\nMore.\n");
		tree.append(
			"quest/m0/epic/two.md",
			"\n## Waiting\n\n- Maintainer: pick a name\n\n### Waiting\n\n- Maintainer: pick\n",
		);

		const out = await quest(tree, "check", "--fix");
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("");
		expect(out.stderr).toContain("quest/m0/epic/one.md:");
		expect(out.stderr).toContain("'### Waiting' must be '## Waiting'");
		expect(out.stderr).toContain("quest/m0/epic/two.md:");
		expect(tree.read("quest/m0/epic/one.md")).toContain("\n### Waiting\n");
		expect(tree.read("quest/m0/epic/two.md")).toContain("\n### Waiting\n");
	});

	test("unlinks a prose link, and leaves a link to a moved quest and a mistyped link for the check", async () => {
		const tree = await diverged((tree) => {
			git(tree.path, "rm", "-q", "quest/m0/epic/one.md");
			git(tree.path, "mv", "quest/m0/epic/two.md", "quest/m0/epic/second.md");
		});
		tree.append(
			"quest/m0/epic/three.md",
			"- [Nope](/quest/m0/epic/nope.md)\n\n## Plan\n\nAfter [one](/quest/m0/epic/one.md).\n",
		);
		git(tree.path, "commit", "-q", "-am", "more links");
		git(tree.path, "merge", "-q", "--no-ff", "-m", "merge", "main");

		const out = await quest(tree, "check", "--fix");
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("M quest/m0/epic/second.md\nM quest/m0/epic/three.md\n");
		expect(tree.read("quest/m0/epic/three.md").replaceAll("\r\n", "\n")).toBe(
			"# [S] Three\n\n## Goal\n\nMore.\n\n## Related\n\n- [Two](/quest/m0/epic/two.md) - similar\n" +
				"- [Nope](/quest/m0/epic/nope.md)\n\n## Plan\n\nAfter one.\n",
		);
		expect(out.stderr).not.toContain("/quest/m0/epic/one.md");
		for (const target of ["two.md", "nope.md"]) {
			expect(out.stderr).toContain(`link does not resolve: /quest/m0/epic/${target}`);
		}
	});

	test("reads deletions relative to a tree nested in its repository", async () => {
		const repo = tempDir();
		const tree = new Tree(join(repo, "nested"));
		Tree.baseline().copy(tree.path);
		committed(new Tree(repo));
		git(repo, "rm", "-q", "nested/quest/m0/epic/one.md");
		git(repo, "commit", "-q", "-m", "finish one");
		expect(await quest(tree, "check", "--fix")).toEqual({
			code: 0,
			stdout: "M quest/m0/epic/two.md\nquest: 4 documents ok\n",
			stderr: "",
		});
	});

	test("drops a link to a quest the merged base added and finished", async () => {
		const planned = "quest/m0/epic/planned.md";
		const tree = await diverged((tree) => {
			tree.write(planned, "# [S] Planned\n\n## Goal\n\nFinished.\n");
			git(tree.path, "add", planned);
			git(tree.path, "commit", "-qm", "add planned");
			git(tree.path, "rm", "-q", planned);
		});
		tree.append("quest/m0/epic/three.md", `- [Planned](/${planned})\n`);
		git(tree.path, "commit", "-qam", "link planned");
		git(tree.path, "merge", "-q", "--no-ff", "-m", "merge main", "main");
		expect(await quest(tree, "check", "--fix")).toEqual({
			code: 0,
			stdout: "M quest/m0/epic/three.md\nquest: 6 documents ok\n",
			stderr: REFERENCE_WARNING,
		});
		expect(tree.read("quest/m0/epic/three.md").replaceAll("\r\n", "\n")).toBe(THREE);
	});

	test("drops a link when the merged base finished one epic and later added another", async () => {
		const finished = "quest/m0/finished/README.md";
		const tree = committed(Tree.baseline().write(finished, "# [S] Finished\n\n## Goal\n\nDone.\n"));
		git(tree.path, "switch", "-qc", "feature");
		tree.append("quest/m0/epic/two.md", `- [Finished](/${finished})\n`);
		git(tree.path, "commit", "-qam", "link the old epic");
		git(tree.path, "switch", "-q", "main");
		git(tree.path, "rm", "-q", finished);
		git(tree.path, "commit", "-qm", "finish the epic");
		tree.write("quest/m0/other/README.md", "# [S] Other\n\n## Goal\n\nUnrelated work.\n");
		git(tree.path, "add", "quest/m0/other");
		git(tree.path, "commit", "-qm", "plan an unrelated epic");
		git(tree.path, "switch", "-q", "feature");
		git(tree.path, "merge", "-q", "--no-ff", "-m", "merge main", "main");
		expect(await quest(tree, "check", "--fix")).toEqual({
			code: 0,
			stdout: "M quest/m0/epic/two.md\nquest: 6 documents ok\n",
			stderr: REFERENCE_WARNING,
		});
		expect(tree.read("quest/m0/epic/two.md").replaceAll("\r\n", "\n")).toBe(TWO);
	});

	test("distinguishes a deletion, a rename and a rewritten move after 1,001 newer quest deletions", async () => {
		const old = "quest/m0/epic/rewritten.md";
		const link = `- [Rewritten](/${old})\n`;
		const tree = committed(
			Tree.baseline()
				.write("quest/m0/epic/three.md", THREE + link)
				.write(old, "old content\n"),
		);
		git(tree.path, "rm", "-q", old, "quest/m0/epic/one.md");
		tree.write("quest/m0/rewritten.md", "# [S] Different\n\n## Goal\n\nA new plan.\n");
		git(tree.path, "add", "quest/m0/rewritten.md");
		git(tree.path, "mv", "quest/m0/epic/two.md", "quest/m0/epic/second.md");
		git(tree.path, "commit", "-qm", "finish one and move two");

		// Each commit deletes the previous path. Distinct contents avoid rename pairing.
		const head = git(tree.path, "rev-parse", "HEAD").trim();
		const history = Array.from(
			{ length: 1_002 },
			(_, i) =>
				"commit refs/heads/history\ncommitter Test <test@example.com> 1700000000 +0000\ndata 4\nnext\n" +
				(i === 0 ? `from ${head}\n` : `D quest/m0/q${i - 1}.md\n`) +
				(i === 1_001 ? "\n" : `M 100644 inline quest/m0/q${i}.md\ndata ${String(i).length}\n${i}\n\n`),
		);
		execFileSync("git", ["-C", tree.path, "fast-import", "--quiet"], { input: history.join("") });
		git(tree.path, "reset", "--hard", "history");
		const out = await quest(tree, "check", "--fix");
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("M quest/m0/epic/second.md\nM quest/m0/epic/three.md\n");
		expect(out.stderr).toContain("link does not resolve: /quest/m0/epic/two.md");
		expect(out.stderr).toContain(`link does not resolve: /${old}`);
		expect(tree.read("quest/m0/epic/three.md").replaceAll("\r\n", "\n")).toBe(
			`# [S] Three\n\n## Goal\n\nMore.\n\n## Related\n\n- [Two](/quest/m0/epic/two.md) - similar\n${link}`,
		);
	});

	test("refuses while a quest file has unresolved conflicts", async () => {
		const tree = await diverged((tree) => {
			tree.write("quest/m0/epic/three.md", "# [S] Three\n\n## Goal\n\nPlanned on main too.\n");
			git(tree.path, "add", "quest/m0/epic/three.md");
		});
		expect(spawnSync("git", ["-C", tree.path, "merge", "-q", "main"]).status).not.toBe(0);
		const before = tree.read("quest/m0/epic/three.md");
		const out = await quest(tree, "check", "--fix");
		expect(out).toEqual({
			code: 1,
			stdout: "",
			stderr: "quest: resolve the merge conflicts in quest/m0/epic/three.md before quest check --fix\n",
		});
		expect(tree.read("quest/m0/epic/three.md")).toBe(before);
	});

	// Trees from before epics stopped listing their children migrate with one run.
	test("strips the child lists of the root, milestones, and epics", async () => {
		const tree = Tree.baseline()
			.append("quest/README.md", "\n## Required\n\n- [M0](/quest/m0/README.md)\n")
			.append("quest/m0/README.md", "\n## Required\n\n- [Epic](/quest/m0/epic/README.md)\n")
			.append(
				"quest/m0/epic/README.md",
				"\n## Required\n\n- [One](/quest/m0/epic/one.md)\n- [Two](/quest/m0/epic/two.md)\n",
			);
		committed(tree);
		expect(await quest(tree, "check", "--fix")).toEqual({
			code: 0,
			stdout: "M quest/README.md\nM quest/m0/README.md\nM quest/m0/epic/README.md\nquest: 5 documents ok\n",
			stderr: REFERENCE_WARNING,
		});
		expect(tree.read("quest/README.md")).toBe(ROOT_README);
		expect(tree.read("quest/m0/README.md")).toBe(M0_README);
		expect(tree.read("quest/m0/epic/README.md")).toBe(EPIC_README);
	});

	test("fails outside a git work tree", async () => {
		const out = await quest(Tree.baseline(), "check", "--fix");
		expect(out.code).toBe(2);
		expect(out.stderr).toContain(
			"is not in a git work tree; quest check --fix reads the deleted quests from git history",
		);
	});
});

test("open pull requests come from every page, by head branch", async () => {
	const requested: string[] = [];
	const deps: GitHubDependencies = {
		token: "test-token",
		quota: "wait",
		now: () => 0,
		sleep: async () => undefined,
		warn: () => undefined,
		fetch: async (input, init) => {
			if (new URL(String(input)).pathname !== "/graphql") return new Response("core quota exhausted", { status: 403 });
			const {
				variables: { after },
			} = JSON.parse(String(init?.body));
			requested.push(after);
			const first = after === null;
			const n = first ? 1 : 2;
			const pullRequests = {
				pageInfo: { hasNextPage: first, endCursor: "second" },
				nodes: [
					{
						number: n,
						title: `PR ${n}`,
						headRefName: first ? "quest/m0/a" : "feature",
						headRefOid: String(n).repeat(40),
						headRepository: first ? { nameWithOwner: "someone/project" } : null,
						baseRefName: "main",
						isDraft: first,
						body: first ? "Notes.\n\n## Waiting\n" : "",
						createdAt: "2026-10-21T12:00:00Z",
						updatedAt: "2026-10-21T13:00:00Z",
						url: `https://github.com/example/project/pull/${n}`,
					},
				],
			};
			return Response.json({ data: { repository: { pullRequests } } });
		},
	};
	const times = { created: Date.parse("2026-10-21T12:00:00Z"), updated: Date.parse("2026-10-21T13:00:00Z") };
	expect(await openPullRequests(new GitHub(deps), { owner: "example", repo: "project" })).toEqual([
		{
			number: 1,
			sha: "1".repeat(40),
			title: "PR 1",
			url: "https://github.com/example/project/pull/1",
			branch: "quest/m0/a",
			base: "main",
			head: "someone/project",
			draft: true,
			...times,
			handedBack: true,
			body: "Notes.\n\n## Waiting\n",
		},
		{
			number: 2,
			sha: "2".repeat(40),
			title: "PR 2",
			url: "https://github.com/example/project/pull/2",
			branch: "feature",
			base: "main",
			head: null,
			draft: false,
			...times,
			handedBack: false,
			body: "",
		},
	]);
	expect(requested).toEqual([null, "second"]);
});

describe("symbolic links", () => {
	const DONE = "# [S] Done\n\n## Goal\n\nGone.\n";
	const LINKING = `${TWO.trimEnd()}\n- [Done](/quest/m0/epic/done.md) - finished\n`;

	/** A committed tree whose `two.md` links a deleted quest, so `quest check --fix` has an edit to make. */
	function dangling(): Tree {
		const tree = committed(Tree.baseline().write("quest/m0/epic/done.md", DONE));
		tree.write("quest/m0/epic/two.md", LINKING);
		rmSync(join(tree.path, "quest/m0/epic/done.md"));
		git(tree.path, "add", "-A");
		git(tree.path, "commit", "-q", "-m", "finish done");
		return tree;
	}

	/** Replace `path` in `tree` with a link to where its content now sits, outside the tree. */
	function moveOutside(tree: Tree, path: string, type: "file" | "junction"): string {
		const outside = join(tempDir(), "target");
		renameSync(join(tree.path, path), outside);
		symlinkSync(outside, join(tree.path, path), type);
		return outside;
	}

	test("check --fix, mv, and rm never write through a linked quest", async () => {
		const tree = dangling();
		const outside = moveOutside(tree, "quest/m0/epic/two.md", "file");

		await quest(tree, "check", "--fix");
		expect((await quest(tree, "mv", "quest/m0/epic/one.md", "quest/m0/epic/first.md")).stdout).toContain("R quest");
		git(tree.path, "commit", "-q", "-m", "move");
		expect(await quest(tree, "rm", "quest/m0/epic/first.md")).toMatchObject({
			stdout: expect.stringContaining("D quest"),
		});
		expect(readFileSync(outside, "utf8")).toBe(LINKING);
	});

	test("mv and rm refuse a linked quest", async () => {
		const tree = committed(Tree.baseline());
		const outside = moveOutside(tree, "quest/m0/epic/two.md", "file");

		const moved = await quest(tree, "mv", "quest/m0/epic/two.md", "quest/m0/epic/second.md");
		expect(moved.code).not.toBe(0);
		expect(moved.stderr).toContain("holds no quest documents");
		const removed = await quest(tree, "rm", "quest/m0/epic/two.md");
		expect(removed.code).not.toBe(0);
		expect(removed.stderr).toContain("is a symbolic link");
		expect(readFileSync(outside, "utf8")).toBe(TWO);
	});

	test("every write refuses a quest directory linked outside the repository, changing nothing", async () => {
		const tree = dangling();
		const outside = moveOutside(tree, "quest", "junction");

		for (const args of [
			["check", "--fix"],
			["mv", "quest/m0/epic/one.md", "quest/m0/epic/first.md"],
			["rm", "quest/m0/epic/one.md"],
		]) {
			const result = await quest(tree, ...args);
			expect([args[0], result.code === 0]).toEqual([args[0], false]);
			expect(result.stderr).toContain("resolves outside");
		}
		expect(readFileSync(join(outside, "m0/epic/two.md"), "utf8")).toBe(LINKING);
		expect(existsSync(join(outside, "m0/epic/one.md"))).toBe(true);
	});

	test("mv refuses a destination linked outside the repository before creating anything there", async () => {
		const tree = committed(Tree.baseline());
		const outside = tempDir();
		symlinkSync(outside, join(tree.path, "quest/m0/away"), "junction");

		const result = await quest(tree, "mv", "quest/m0/epic/one.md", "quest/m0/away/new/one.md");
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("quest/m0/away resolves outside");
		expect(readdirSync(outside)).toEqual([]);
		expect(existsSync(join(tree.path, "quest/m0/epic/one.md"))).toBe(true);
	});
});
