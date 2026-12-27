// The check that a head only merged the base since a review, against real merges.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commit, git, gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { history } from "@kixel-ai/quest-github/history";
import { baseMergeReaches, tokenFetch } from "../src/pr/base-merge";
import { tempDir } from "./fixture";
import { repository } from "./quest-repository";

/** Numbered lines, with `edits` replacing some by number. */
const lines = (edits: Record<number, string> = {}) =>
	Array.from({ length: 20 }, (_, i) => `${edits[i + 1] ?? `line ${i + 1}`}\n`).join("");

/** Merge `main` into the current branch, without a commit when `stop` is set; whether it merged cleanly. */
function mergeMain(dir: string, stop = false): boolean {
	const args = ["-C", dir, "merge", "-q", "--no-edit", ...(stop ? ["--no-commit"] : []), "main"];
	return spawnSync("git", args, { encoding: "utf8" }).status === 0;
}

/** Commit an interrupted merge as it now stands in the work tree. */
function conclude(dir: string): string {
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "--no-edit");
	return git(dir, "rev-parse", "HEAD");
}

/** A GitHub-style two-parent merge, with optional deterministic quest edits staged before commit-tree. */
function mergedTree(dir: string, head: string, base: string, edits: Record<string, string | null> = {}): string {
	git(dir, "switch", "-q", "--detach", head);
	if (spawnSync("git", ["-C", dir, "merge", "-q", "--no-commit", base], { encoding: "utf8" }).status !== 0)
		throw new Error("test merge conflicted");
	for (const [path, text] of Object.entries(edits)) {
		if (text === null) rmSync(join(dir, path), { force: true });
		else {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), text);
		}
	}
	git(dir, "add", "-A");
	const tree = git(dir, "write-tree");
	const merge = git(dir, "commit-tree", tree, "-p", head, "-p", base, "-m", "merge");
	git(dir, "reset", "-q", "--hard", head);
	return merge;
}

/** A PR branch `pr` that edits line 5 of `a.txt`, reviewed at its tip, and a base that edits line 7 since. */
function reviewed(): { dir: string; reviewed: string } {
	const dir = repository();
	commit(dir, { "a.txt": lines(), "b.txt": "b\n" });
	git(dir, "switch", "-q", "-c", "pr");
	const head = commit(dir, { "a.txt": lines({ 5: "ours" }) });
	git(dir, "switch", "-q", "main");
	commit(dir, { "a.txt": lines({ 7: "theirs" }) });
	git(dir, "switch", "-q", "pr");
	return { dir, reviewed: head };
}

const PROJECT = { owner: "example", repo: "project" };

const refuse = () => {
	throw new Error("nothing to fetch");
};

/** Whether a review of `reviewed` carries to `head`, on the base `main`, with every commit already in `dir`. */
const carries = (dir: string, reviewed: string, head = git(dir, "rev-parse", "HEAD")) =>
	baseMergeReaches(dir, refuse)({ repository: PROJECT, head, base: git(dir, "rev-parse", "main"), reviewed });

/** Whether a review of `reviewed` carries to `HEAD` where the base's merges may regenerate files. */
const regenerates = (dir: string, reviewed: string) =>
	baseMergeReaches(
		dir,
		refuse,
	)({
		repository: PROJECT,
		head: git(dir, "rev-parse", "HEAD"),
		base: git(dir, "rev-parse", "main"),
		reviewed,
		allowGenerated: true,
	});

/** `git merge-file`'s clean merge of three texts, or null when it conflicts. */
function mergeFile(ours: string, base: string, theirs: string): string | null {
	const dir = tempDir();
	const files = [ours, base, theirs].map((text, i) => {
		writeFileSync(join(dir, String(i)), text);
		return join(dir, String(i));
	});
	const merged = spawnSync("git", ["merge-file", "-p", ...files], { encoding: "utf8" });
	return merged.status === 0 ? merged.stdout : null;
}

describe("a review carries", () => {
	test("carries a protected-path PR across deterministic quest pruning", async () => {
		const dir = repository();
		const quest = (name: string, link = "") =>
			`# [S] ${name}\n\n## Goal\n\nDo ${name}.${link ? `\n\n## Related\n\n- [Q](/quest/m0/q.md) - q` : ""}\n`;
		commit(dir, {
			".gitattributes": "quest/** merge=quest\n",
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nM0.\n",
			"quest/m0/q.md": quest("Q"),
			".github/workflows/ci.yml": "name: ci\n",
		});
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, {
			".github/workflows/ci.yml": "name: ci\n# reviewed\n",
			"quest/m0/y.md": quest("Y", "q"),
		});
		git(dir, "switch", "-q", "main");
		const base = commit(dir, { "quest/m0/q.md": null });
		git(dir, "switch", "-q", "pr");
		const merged = mergedTree(dir, head, base, { "quest/m0/y.md": quest("Y") });
		expect(await carries(dir, head, merged)).toBe(true);
		expect(await carries(dir, head, mergedTree(dir, head, base))).toBe(true);
		const extras: Record<string, string | null>[] = [
			{ "quest/m0/y.md": quest("Changed") },
			{ "quest/m0/y.md": quest("Y"), ".github/workflows/ci.yml": "name: changed\n" },
		];
		for (const extra of extras) {
			expect(await carries(dir, head, mergedTree(dir, head, base, extra))).toBe(false);
		}
	});

	test.each([true, false])("only the base chooses whether an emptied epic may be removed (prune=%s)", async (prune) => {
		const dir = repository();
		const group = "quest/m0/group/README.md";
		const optOut = { "quest.toml": "[land]\nprune_empty_epics = false\n" };
		commit(dir, {
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nMilestone.\n",
			[group]: "# Group\n\n## Goal\n\nGroup.\n",
			"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
			"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
		});
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "quest/m0/group/x.md": null, ...(prune ? optOut : {}) });
		git(dir, "switch", "-q", "main");
		const base = commit(dir, { "quest/m0/group/y.md": null, ...(prune ? {} : optOut) });
		expect(await carries(dir, head, mergedTree(dir, head, base))).toBe(true);
		expect(await carries(dir, head, mergedTree(dir, head, base, { [group]: null }))).toBe(prune);
	});

	test.each([true, false])("keeping a deletion requires a link-only edit (link only=%s)", async (linksOnly) => {
		const dir = repository();
		const q = "quest/m0/q.md";
		const y = "quest/m0/y.md";
		const before = "# [S] Q\n\n## Goal\n\nDo Q.\n";
		const after = "# [S] Y\n\n## Goal\n\nDo Y.\n";
		commit(dir, { [q]: before, [y]: `${after}\n## Related\n\n- [Q](/${q})\n` });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, {
			[q]: linksOnly ? `${before}\n## Related\n\n- [Y](/${y})\n` : before.replace("Do Q", "Edited"),
		});
		git(dir, "switch", "-q", "main");
		commit(dir, { [q]: null });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir, true)).toBe(false);
		rmSync(join(dir, q));
		writeFileSync(join(dir, y), after);
		expect(await carries(dir, head, conclude(dir))).toBe(linksOnly);
	});

	test.each(["pr deletion", "base move"])("carries across deterministic %s link cleanup", async (kind) => {
		const dir = repository();
		const quest = (name: string, target?: string) =>
			`# [S] ${name}\n\n## Goal\n\nDo ${name}.${target ? `\n\n## Related\n\n- [Q](/quest/m0/${target}.md) - q` : ""}\n`;
		commit(dir, {
			".gitattributes": "quest/** merge=quest\n",
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/README.md": "# M0\n\n## Goal\n\nM0.\n",
			"quest/m0/q.md": quest("Q"),
			"quest/m0/z.md": quest("Z", "q"),
		});
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, kind === "pr deletion" ? { "quest/m0/q.md": null } : { "quest/m0/y.md": quest("Y", "q") });
		git(dir, "switch", "-q", "main");
		let base: string;
		if (kind === "pr deletion") base = commit(dir, { "quest/m0/y.md": quest("Y", "q") });
		else {
			git(dir, "mv", "quest/m0/q.md", "quest/m0/q2.md");
			base = commit(dir, {});
		}
		git(dir, "switch", "-q", "pr");
		const merged = mergedTree(
			dir,
			head,
			base,
			kind === "pr deletion" ? { "quest/m0/y.md": quest("Y") } : { "quest/m0/y.md": quest("Y", "q2") },
		);
		expect(await carries(dir, head, merged)).toBe(true);
	});

	test("across clean merges of the base next to the PR's lines, whose diff text changed", async () => {
		const { dir, reviewed: head } = reviewed();
		expect(mergeMain(dir)).toBe(true);
		expect(git(dir, "diff", "main...HEAD")).not.toBe(git(dir, "diff", `main...${head}`));
		expect(await carries(dir, head)).toBe(true);
		git(dir, "switch", "-q", "main");
		commit(dir, { "a.txt": lines({ 7: "theirs", 3: "again" }), "c.txt": "c\n" });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("across a clean merge where attributes the check cannot parse name only other files", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		commit(dir, { ".gitattributes": "images/*.[pP][nN][gG] binary\n" });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("across a clean merge of a file the base added under a directory the PR deleted", async () => {
		const dir = repository();
		commit(dir, { "d/a.txt": "a\n", "d/b.txt": "b\n", "e.txt": "e\n" });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "d/a.txt": null, "d/b.txt": null });
		git(dir, "switch", "-q", "main");
		commit(dir, { "d/c.txt": "c\n" });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("across a clean merge where both sides deleted a file and neither added one", async () => {
		const dir = repository();
		commit(dir, { "d/a.txt": "a\n", "d/b.txt": "b\n", "e.txt": "e\n" });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "d/a.txt": null, "d/b.txt": null });
		git(dir, "switch", "-q", "main");
		commit(dir, { "d/a.txt": null, "e.txt": "changed\n" });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("across a clean merge the base renamed a file in", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		git(dir, "mv", "a.txt", "moved.txt");
		commit(dir, {});
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("composes chained base renames before carrying quest link cleanup", async () => {
		const dir = repository();
		const quest = (name: string, target?: string) =>
			`# [S] ${name}\n\n## Goal\n\nDo ${name}.${target ? `\n\n## Related\n\n- [Q](/quest/m0/${target}.md) - q` : ""}\n`;
		commit(dir, {
			".gitattributes": "quest/** merge=quest\n",
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/q.md": quest("Q"),
		});
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "quest/m0/y.md": quest("Y", "q") });
		git(dir, "switch", "-q", "main");
		git(dir, "mv", "quest/m0/q.md", "quest/m0/q2.md");
		commit(dir, {});
		git(dir, "mv", "quest/m0/q2.md", "quest/m0/q3.md");
		const base = commit(dir, {});
		git(dir, "switch", "-q", "pr");
		const merged = mergedTree(dir, head, base, { "quest/m0/y.md": quest("Y", "q3") });
		expect(await carries(dir, head, merged)).toBe(true);
	});

	test("handles a chained rename that returns to its original path", async () => {
		const dir = repository();
		const quest = (name: string, target?: string) =>
			`# [S] ${name}\n\n## Goal\n\nDo ${name}.${target ? `\n\n## Related\n\n- [Q](/quest/m0/${target}.md) - q` : ""}\n`;
		commit(dir, {
			".gitattributes": "quest/** merge=quest\n",
			"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
			"quest/m0/q.md": quest("Q"),
		});
		git(dir, "switch", "-q", "main");
		git(dir, "mv", "quest/m0/q.md", "quest/m0/q2.md");
		const middle = commit(dir, {});
		git(dir, "switch", "-q", "-c", "pr", middle);
		const head = commit(dir, { "quest/m0/y.md": quest("Y", "q2") });
		git(dir, "switch", "-q", "main");
		git(dir, "mv", "quest/m0/q2.md", "quest/m0/q.md");
		const base = commit(dir, {});
		git(dir, "switch", "-q", "pr");
		const merged = mergedTree(dir, head, base, { "quest/m0/y.md": quest("Y", "q") });
		expect(await carries(dir, head, merged)).toBe(true);
	});

	test("across a clean merge that keeps the base's mode change on a file the PR edited", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		chmodSync(join(dir, "a.txt"), 0o755);
		commit(dir, {});
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});
});

describe("a merge both sides changed a file in", () => {
	/** A PR that writes `ours` over `base` in `a.txt`, reviewed, and a base that writes `theirs`, merged in. */
	function merged(ours: string, base: string, theirs: string) {
		const dir = repository();
		commit(dir, { "a.txt": base });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "a.txt": ours });
		git(dir, "switch", "-q", "main");
		commit(dir, { "a.txt": theirs });
		git(dir, "switch", "-q", "pr");
		return { dir, head, clean: mergeMain(dir) };
	}

	test("carries where git's histogram merge is clean, though merge-file's Myers merge conflicts", async () => {
		const [ours, base, theirs] = ["x\n}\n}\n\na\nb\n\n\n", "x\n}\n}\nb\n\nb\n\n", "}\n}\n}\nb\n\n\n"];
		expect(mergeFile(ours, base, theirs)).toBeNull();
		const { dir, head, clean } = merged(ours, base, theirs);
		expect(clean).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("does not carry a conflict git's histogram merge left, resolved as Myers would have merged it", async () => {
		const [ours, base, theirs] = ["c\n\nc\n", "}\nc\nc\n", "c\nc\n}\n"];
		const myers = mergeFile(ours, base, theirs)!;
		const { dir, head, clean } = merged(ours, base, theirs);
		expect(clean).toBe(false);
		writeFileSync(join(dir, "a.txt"), myers);
		conclude(dir);
		expect(await carries(dir, head)).toBe(false);
	});
});

describe("a review does not carry", () => {
	test("across a writer's commit after the merge", async () => {
		const { dir, reviewed: head } = reviewed();
		mergeMain(dir);
		commit(dir, { "b.txt": "changed\n" });
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a merge of a branch the base does not reach", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "-c", "other", "main");
		commit(dir, { "c.txt": "c\n" });
		git(dir, "switch", "-q", "pr");
		git(dir, "merge", "-q", "--no-edit", "other");
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a merge with a change of its own, to a file either side touched or neither", async () => {
		for (const edit of [{ "a.txt": lines({ 5: "ours", 7: "theirs", 9: "mine" }) }, { "b.txt": "evil\n" }]) {
			const { dir, reviewed: head } = reviewed();
			expect(mergeMain(dir, true)).toBe(true);
			for (const [path, text] of Object.entries(edit)) writeFileSync(join(dir, path), text);
			conclude(dir);
			expect(await carries(dir, head)).toBe(false);
		}
	});

	test("across a hand-resolved conflict, even one resolved to either side", async () => {
		for (const side of ["ours", "theirs", "both"]) {
			const { dir, reviewed: head } = reviewed();
			git(dir, "switch", "-q", "main");
			commit(dir, { "a.txt": lines({ 5: "clash", 7: "theirs" }) });
			git(dir, "switch", "-q", "pr");
			expect(mergeMain(dir)).toBe(false);
			if (side === "both") writeFileSync(join(dir, "a.txt"), lines({ 5: "ours clash", 7: "theirs" }));
			else git(dir, "checkout", `--${side}`, "a.txt");
			conclude(dir);
			expect(await carries(dir, head)).toBe(false);
		}
	});

	test("across a merge of a binary file both sides changed", async () => {
		const dir = repository();
		commit(dir, { "a.bin": new Uint8Array([0, 1, 2]) });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "a.bin": new Uint8Array([0, 1, 3]) });
		git(dir, "switch", "-q", "main");
		commit(dir, { "a.bin": new Uint8Array([0, 1, 4]) });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(false);
		git(dir, "checkout", "--theirs", "a.bin");
		conclude(dir);
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a rename the base deleted the source of, resolved by keeping the PR's file", async () => {
		const dir = repository();
		commit(dir, { "quest/x.md": "# [S] X\n\n## Goal\n\nDo x.\n", "b.txt": "b\n" });
		git(dir, "switch", "-q", "-c", "pr");
		git(dir, "mv", "quest/x.md", "quest/y.md");
		const head = commit(dir, {});
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": null });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(false);
		git(dir, "add", "-A");
		conclude(dir);
		expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD")).toBe("b.txt\nquest/y.md");
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a rename into another directory the base deleted the source of, both leaving the same directory", async () => {
		const dir = repository();
		commit(dir, { "quest/active/x.md": "# [S] X\n\n## Goal\n\nDo x.\n", "quest/active/y.md": "# [S] Y\n" });
		git(dir, "switch", "-q", "-c", "pr");
		git(dir, "mv", "quest/active/x.md", "quest/archive.md");
		const head = commit(dir, {});
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/active/x.md": null });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(false);
		git(dir, "add", "-A");
		conclude(dir);
		expect(git(dir, "ls-tree", "-r", "--name-only", "HEAD")).toBe("quest/active/y.md\nquest/archive.md");
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a clean merge of a file a POSIX bracket class in its attributes gives another merge", async () => {
		const attributes = "fixtures/[[:digit:]]*.txt -merge\n";
		const dir = repository();
		commit(dir, { ".gitattributes": attributes, "fixtures/1.txt": lines() });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "fixtures/1.txt": lines({ 5: "ours" }) });
		git(dir, "switch", "-q", "main");
		commit(dir, { "fixtures/1.txt": lines({ 7: "theirs" }) });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(false);
		writeFileSync(join(dir, "fixtures/1.txt"), lines({ 5: "ours", 7: "theirs" }));
		conclude(dir);
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a hand merge of a file the base's attributes let no merge touch", async () => {
		for (const attributes of ["a.txt -merge\n", "a.txt binary\n", "[attr]m -merge\n* m\n"]) {
			const { dir, reviewed: head } = reviewed();
			git(dir, "switch", "-q", "main");
			commit(dir, { ".gitattributes": attributes });
			git(dir, "switch", "-q", "pr");
			mergeMain(dir, true);
			writeFileSync(join(dir, "a.txt"), lines({ 5: "ours", 7: "theirs" }));
			conclude(dir);
			expect(await carries(dir, head)).toBe(false);
		}
	});

	test("across a conflict only the PR's own attributes or the clone's settings merge", async () => {
		const dir = repository();
		commit(dir, { "a.txt": "a\n" });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "a.txt": "ours\n", ".gitattributes": "a.txt merge=union\n" });
		git(dir, "switch", "-q", "main");
		commit(dir, { "a.txt": "theirs\n" });
		git(dir, "switch", "-q", "pr");
		git(dir, "config", "merge.default", "union");
		expect(mergeMain(dir)).toBe(true);
		expect(git(dir, "show", "HEAD:a.txt")).toBe("ours\ntheirs");
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a merge the clone's own driver made without the base's change", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		commit(dir, { ".gitattributes": "a.txt merge=ours\n" });
		git(dir, "switch", "-q", "pr");
		commit(dir, { ".gitattributes": "a.txt merge=ours\n" });
		const own = git(dir, "rev-parse", "HEAD");
		git(dir, "config", "merge.ours.driver", "true");
		expect(mergeMain(dir)).toBe(true);
		expect(git(dir, "show", "HEAD:a.txt")).toBe(git(dir, "show", `${head}:a.txt`));
		expect(await carries(dir, own)).toBe(false);
	});

	test("to a head the base already holds", async () => {
		const { dir, reviewed: head } = reviewed();
		expect(mergeMain(dir)).toBe(true);
		const merged = git(dir, "rev-parse", "HEAD");
		git(dir, "switch", "-q", "main");
		git(dir, "merge", "-q", "--ff-only", "pr");
		expect(await carries(dir, head, merged)).toBe(false);
	});
});

describe("a merge that regenerates files", () => {
	const manifest = (...paths: string[]) =>
		`[land.generated]\npaths = ${JSON.stringify(paths)}\ncommand = ["regenerate"]\n`;

	/**
	 * A PR and a base that each edit `a.txt` apart, over `files` and what each side writes, with the base merged into
	 * the PR and `HEAD` that merge, holding `result` too.
	 */
	function regenerated(
		files: Record<string, string | Uint8Array | null>,
		ours: Record<string, string | Uint8Array | null>,
		theirs: Record<string, string | Uint8Array | null>,
		result: Record<string, string | null>,
	) {
		const dir = repository();
		commit(dir, { "a.txt": lines(), "b.txt": "b\n", ...files });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "a.txt": lines({ 5: "ours" }), ...ours });
		git(dir, "switch", "-q", "main");
		commit(dir, { "a.txt": lines({ 7: "theirs" }), ...theirs });
		git(dir, "switch", "-q", "pr");
		const clean = mergeMain(dir, true);
		write(dir, result);
		conclude(dir);
		return { dir, head, clean };
	}

	/** Write each of `files` in the work tree, or remove it when null. */
	function write(dir: string, files: Record<string, string | null>): void {
		for (const [path, text] of Object.entries(files)) {
			if (text === null) rmSync(join(dir, path), { force: true });
			else {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), text);
			}
		}
	}

	const DECLARED = { "quest.toml": manifest("gen.lock", "gen"), "gen.lock": "base\n" };

	test("carries where allowed across one and across several, and never where not", async () => {
		const { dir, head, clean } = regenerated(DECLARED, {}, {}, { "gen.lock": "both\n", "gen/new.txt": "new\n" });
		expect(clean).toBe(true);
		const ask = baseMergeReaches(dir, refuse);
		const asked = { repository: PROJECT, base: git(dir, "rev-parse", "main"), reviewed: head };
		const at = { ...asked, head: git(dir, "rev-parse", "HEAD") };
		// One check answers both ways, whichever is asked first.
		expect(await ask({ ...at, allowGenerated: true })).toBe(true);
		expect(await ask(at)).toBe(false);
		expect(await ask({ ...at, allowGenerated: true })).toBe(true);
		git(dir, "switch", "-q", "main");
		commit(dir, { "c.txt": "c\n" });
		git(dir, "switch", "-q", "pr");
		mergeMain(dir, true);
		write(dir, { "gen.lock": null });
		conclude(dir);
		expect(await regenerates(dir, head)).toBe(true);
		expect(await carries(dir, head)).toBe(false);
	});

	test("carries across conflicts in generated files, whatever their merge attribute", async () => {
		const bytes = (last: number) => new Uint8Array([0, 1, last]);
		const files = {
			...DECLARED,
			".gitattributes": "gen/attributed.txt -merge\n",
			"gen/attributed.txt": "base\n",
			"gen/binary": bytes(1),
			"gen/deleted.txt": "base\n",
		};
		const { dir, head, clean } = regenerated(
			files,
			{ "gen.lock": "ours\n", "gen/attributed.txt": "ours\n", "gen/binary": bytes(2), "gen/deleted.txt": null },
			{
				"gen.lock": "theirs\n",
				"gen/attributed.txt": "theirs\n",
				"gen/binary": bytes(3),
				"gen/deleted.txt": "theirs\n",
			},
			{ "gen.lock": "both\n", "gen/attributed.txt": "both\n", "gen/binary": "both\n", "gen/deleted.txt": "both\n" },
		);
		expect(clean).toBe(false);
		expect(await regenerates(dir, head)).toBe(true);
		expect(await carries(dir, head)).toBe(false);
	});

	test("carries across a generated conflict beside one the quest driver resolved", async () => {
		const quest = (...names: string[]) =>
			`# [S] X\n\n## Goal\n\nDo x.\n\n## Related\n\n${names.map((name) => `- [${name}](/quest/${name}.md)\n`).join("")}`;
		const files = { ...DECLARED, ".gitattributes": "quest/** merge=quest\n", "quest/x.md": quest("a", "b", "c") };
		const ours = { "gen.lock": "ours\n", "quest/x.md": quest("a", "b", "x", "c") };
		const theirs = { "gen.lock": "theirs\n", "quest/x.md": quest("a", "c") };
		const { dir, head } = regenerated(files, ours, theirs, { "gen.lock": "both\n" });
		expect(git(dir, "show", "HEAD:quest/x.md")).toBe(quest("a", "x", "c").trimEnd());
		expect(await regenerates(dir, head)).toBe(true);
		const other = regenerated(files, ours, theirs, { "gen.lock": "both\n", "quest/x.md": quest("a", "c", "x") });
		expect(await regenerates(other.dir, other.head)).toBe(false);
	});

	test("does not carry a change to any other file, or a conflict in one", async () => {
		const edits: Record<string, string>[] = [
			{ "b.txt": "evil\n" },
			{ "gen.lock.txt": "evil\n" },
			{ "a.txt": lines({ 5: "ours", 9: "mine" }) },
		];
		for (const edit of edits) {
			const { dir, head } = regenerated(DECLARED, {}, {}, { "gen.lock": "both\n", ...edit });
			expect(await regenerates(dir, head)).toBe(false);
		}
		const { dir, head } = regenerated(
			DECLARED,
			{ "b.txt": "ours\n", "gen.lock": "ours\n" },
			{ "b.txt": "theirs\n", "gen.lock": "theirs\n" },
			{ "b.txt": "theirs\n", "gen.lock": "both\n" },
		);
		expect(await regenerates(dir, head)).toBe(false);
	});

	test("carries where the base's manifest includes another, and never where that one is missing", async () => {
		const root = `[repo]\ninclude = ["ci/quest.toml"]\n${manifest("gen.lock")}`;
		const included = '[tests.a]\ntier = "pr"\nrun = "a"\n';
		for (const [ci, carried] of [
			[included, true],
			[null, false],
		] as const) {
			const files = { ...DECLARED, "quest.toml": root, ...(ci === null ? {} : { "ci/quest.toml": ci }) };
			const { dir, head } = regenerated(files, {}, {}, { "gen.lock": "both\n" });
			expect(await regenerates(dir, head)).toBe(carried);
		}
	});

	test("does not carry a workflow, an action, or a code owners file, changed or in conflict", async () => {
		for (const path of [".github/workflows/ci.yml", ".github/actions/a/action.yml", ".github/CODEOWNERS"]) {
			const files = { "quest.toml": manifest(".github"), [path]: "base\n", ".github/other.txt": "base\n" };
			const changed = regenerated(files, {}, {}, { [path]: "both\n" });
			expect(await regenerates(changed.dir, changed.head)).toBe(false);
			const clash = regenerated(files, { [path]: "ours\n" }, { [path]: "theirs\n" }, { [path]: "theirs\n" });
			expect(await regenerates(clash.dir, clash.head)).toBe(false);
			const other = regenerated(files, {}, {}, { ".github/other.txt": "both\n" });
			expect(await regenerates(other.dir, other.head)).toBe(true);
		}
	});

	test("does not carry a submodule at a generated path, added or in conflict", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		commit(dir, DECLARED);
		git(dir, "switch", "-q", "pr");
		mergeMain(dir, true);
		git(dir, "update-index", "--add", "--cacheinfo", `160000,${head},gen/sub`);
		git(dir, "commit", "-q", "--no-edit");
		expect(await regenerates(dir, head)).toBe(false);

		const clash = repository();
		const root = commit(clash, { ...DECLARED, "b.txt": "b\n" });
		const pin = (sha: string) => {
			git(clash, "update-index", "--add", "--cacheinfo", `160000,${sha},gen/sub`);
			git(clash, "commit", "-q", "-m", "pin");
			return git(clash, "rev-parse", "HEAD");
		};
		const first = pin(root);
		git(clash, "switch", "-q", "-c", "pr");
		const own = pin("1".repeat(40));
		git(clash, "switch", "-q", "main");
		const main = pin("2".repeat(40));
		expect(git(clash, "merge-base", own, main)).toBe(first);
		// The merge settles the conflict with an ordinary file.
		git(clash, "switch", "-q", "--detach", main);
		git(clash, "update-index", "--force-remove", "gen/sub");
		const tree = git(clash, "write-tree");
		git(clash, "switch", "-q", "-f", "pr");
		const merge = git(clash, "commit-tree", tree, "-p", own, "-p", main, "-m", "merge");
		git(clash, "reset", "-q", "--hard", merge);
		expect(await regenerates(clash, own)).toBe(false);
	});

	test("does not carry a moved submodule that .gitmodules hides from diffs", async () => {
		const dir = repository();
		const pin = (sha: string) => git(dir, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
		commit(dir, { ".gitmodules": '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n' });
		mkdirSync(join(dir, "sub"));
		pin("1".repeat(40));
		git(dir, "commit", "-q", "-m", "pin");
		git(dir, "switch", "-q", "-c", "pr");
		git(dir, "commit", "-q", "--allow-empty", "-m", "ours");
		const head = git(dir, "rev-parse", "HEAD");
		git(dir, "switch", "-q", "main");
		git(dir, "commit", "-q", "--allow-empty", "-m", "theirs");
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir, true)).toBe(true);
		pin("2".repeat(40));
		git(dir, "commit", "-q", "-m", "merge");
		expect(git(dir, "rev-parse", "HEAD:sub")).toBe("2".repeat(40));
		expect(await carries(dir, head)).toBe(false);
		expect(await regenerates(dir, head)).toBe(false);
	});

	test("does not carry paths only the PR declares, or a base manifest that does not parse", async () => {
		const plain = { "gen.lock": "base\n" };
		const added = regenerated(plain, { "quest.toml": manifest("gen.lock") }, {}, { "gen.lock": "both\n" });
		expect(await regenerates(added.dir, added.head)).toBe(false);
		const widened = regenerated(DECLARED, { "quest.toml": manifest("gen.lock", "b.txt") }, {}, { "b.txt": "evil\n" });
		expect(await regenerates(widened.dir, widened.head)).toBe(false);
		const invalid = { ...plain, "quest.toml": `${manifest("gen.lock")}unknown = 1\n` };
		const broken = regenerated(invalid, {}, {}, { "gen.lock": "both\n" });
		expect(await regenerates(broken.dir, broken.head)).toBe(false);
		// The strict check still applies.
		const strict = regenerated(invalid, {}, {}, {});
		expect(await regenerates(strict.dir, strict.head)).toBe(true);
	});

	test("does not carry a directory rename git only suggests, even within generated paths", async () => {
		const files = { ...DECLARED, "gen/old/x.txt": lines(), "gen/old/y.txt": lines({ 1: "y" }) };
		const moved = {
			"gen/old/x.txt": null,
			"gen/old/y.txt": null,
			"gen/new/x.txt": lines(),
			"gen/new/y.txt": lines({ 1: "y" }),
		};
		const { dir, head, clean } = regenerated(files, moved, { "gen/old/z.txt": "z\n" }, {});
		expect(clean).toBe(false);
		expect(await regenerates(dir, head)).toBe(false);
	});
});

describe("a clone", () => {
	/** A merged PR in `dir`, and what asks whether its review carries. */
	function merged() {
		const { dir, reviewed: head } = reviewed();
		mergeMain(dir);
		const [tip, base] = git(dir, "rev-parse", "HEAD", "main").split("\n") as [string, string];
		return { dir, asked: { repository: PROJECT, head: tip, base, reviewed: head } };
	}

	test("fetches the commits it lacks from GitHub, writing no ref", async () => {
		const { dir, asked } = merged();
		const clone = repository();
		git(clone, "config", `url.${dir}.insteadOf`, "https://github.com/example/project.git");
		expect(await baseMergeReaches(clone, tokenFetch(clone, "token"))(asked)).toBe(true);
		expect(git(clone, "for-each-ref")).toBe("");
		expect(await baseMergeReaches(clone, refuse)(asked)).toBe(true);
	});

	test("fetches no base for a head that merges nothing", async () => {
		const { dir, reviewed: head } = reviewed();
		const pushed = commit(dir, { "b.txt": "changed\n" });
		const asked = { repository: PROJECT, head: pushed, base: "f".repeat(40), reviewed: head };
		expect(await baseMergeReaches(dir, refuse)(asked)).toBe(false);
		// Nor in a shallow clone, whose boundary such a head may be.
		const shallow = tempDir();
		git(shallow, "clone", "-q", "--depth=1", "--branch=pr", `file://${dir}`, ".");
		expect(await baseMergeReaches(shallow, refuse)(asked)).toBe(false);
	});

	test("that cannot tell throws, never answering that a review does not carry", async () => {
		const { dir, asked } = merged();
		await expect(baseMergeReaches(repository(), refuse)(asked)).rejects.toThrow("nothing to fetch");
		const outside = tempDir();
		const fetch = tokenFetch(outside, async () => "token");
		await expect(baseMergeReaches(outside, fetch)(asked)).rejects.toThrow("not a git repository");
		const shallow = tempDir();
		git(shallow, "clone", "-q", "--depth=1", "--branch=pr", `file://${dir}`, ".");
		await expect(baseMergeReaches(shallow, refuse)(asked)).rejects.toThrow("is a shallow clone");
	});
});

test("GitHub's merge base is the one it names when it is the only one, and none when there are several", async () => {
	const dir = repository();
	const root = commit(dir, { "a.txt": "a\n" });
	git(dir, "switch", "-q", "-c", "left");
	const left = commit(dir, { "l.txt": "l\n" });
	git(dir, "switch", "-q", "-c", "right", root);
	const right = commit(dir, { "r.txt": "r\n" });
	const routes = gitRoutes(dir);
	const github = new GitHubReader({
		readToken: "token",
		quota: "wait",
		now: () => 0,
		sleep: async () => {},
		warn: () => {},
		fetch: async (url, init) => (await routes(new URL(String(url)), init))!,
	});
	const reader = history(github, PROJECT);
	expect(await reader.mergeBase(left, right)).toBe(root);
	// A criss-cross: each side merges the other's first commit.
	git(dir, "merge", "-q", "--no-edit", left);
	const crossed = git(dir, "rev-parse", "HEAD");
	git(dir, "switch", "-q", "left");
	git(dir, "merge", "-q", "--no-edit", right);
	const other = git(dir, "rev-parse", "HEAD");
	expect(git(dir, "merge-base", "--all", crossed, other).split("\n")).toHaveLength(2);
	expect(await reader.mergeBase(crossed, other)).toBeNull();
	expect(await reader.mergeBase(other, crossed)).toBeNull();
});

describe("a quest file", () => {
	const quest = (plan: string, related: string[]) =>
		`# [S] Example\n\n## Goal\n\nDo it.\n\n## Plan\n\n${plan}\n\n## Related\n\n${related
			.map((name) => `- [${name}](/quest/${name}.md) - ${name}`)
			.join("\n")}\n`;
	const ATTRIBUTES = "* text=auto eol=lf\n\nquest/** merge=quest\n";

	/** A quest the PR and the base each edit, reviewed at the PR's edit. */
	function diverged(
		ours: string,
		theirs: string,
		attributes = ATTRIBUTES,
		base = quest("First.\n\nSecond.", ["a", "b", "c"]),
	) {
		const dir = repository();
		commit(dir, { ".gitattributes": attributes, "quest/x.md": base });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "quest/x.md": ours });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": theirs });
		git(dir, "switch", "-q", "pr");
		return { dir, head };
	}

	test("carries across a clean merge of separate paragraphs", async () => {
		const { dir, head } = diverged(
			quest("First, ours.\n\nSecond.", ["a", "b", "c"]),
			quest("First.\n\nSecond, theirs.", ["a", "b", "c"]),
		);
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("carries across a merge whose only conflict is a link list the quest driver resolved", async () => {
		const ours = quest("First.\n\nSecond.", ["a", "b", "x", "c"]);
		const theirs = quest("First.\n\nSecond.", ["a", "c"]);
		const { dir, head } = diverged(ours, theirs);
		expect(mergeMain(dir)).toBe(true);
		expect(git(dir, "show", "HEAD:quest/x.md")).toBe(quest("First.\n\nSecond.", ["a", "x", "c"]).trimEnd());
		expect(await carries(dir, head)).toBe(true);
	});

	test("carries across a merge whose only conflict is a prose line each side re-linked elsewhere", async () => {
		const line = (a: string, b: string) => `Split from ${a} and ${b}.\n\nSecond.`;
		const { dir, head } = diverged(
			quest(line("[a](/quest/a.md)", "[#2](https://github.com/o/r/pull/2)"), ["a", "b", "c"]),
			quest(line("[#1](https://github.com/o/r/pull/1)", "[b](/quest/b.md)"), ["a", "b", "c"]),
			ATTRIBUTES,
			quest(line("[a](/quest/a.md)", "[b](/quest/b.md)"), ["a", "b", "c"]),
		);
		expect(mergeMain(dir)).toBe(true);
		expect(git(dir, "show", "HEAD:quest/x.md")).toBe(
			quest(line("[#1](https://github.com/o/r/pull/1)", "[#2](https://github.com/o/r/pull/2)"), [
				"a",
				"b",
				"c",
			]).trimEnd(),
		);
		expect(await carries(dir, head)).toBe(true);
	});

	test("carries across the land watcher's merge, which lists the base's links before the PR's", async () => {
		const { dir, head } = diverged(
			quest("First.\n\nSecond.", ["a", "b", "c", "p"]),
			quest("First.\n\nSecond.", ["a", "b", "c", "m"]),
		);
		// As `quest land` merges: the PR into the base, recorded with the PR head as the first parent.
		const main = git(dir, "rev-parse", "main");
		git(dir, "switch", "-q", "--detach", main);
		git(dir, "merge", "-q", "--no-ff", "--no-commit", head);
		const tree = git(dir, "write-tree");
		expect(git(dir, "show", ":quest/x.md")).toBe(quest("First.\n\nSecond.", ["a", "b", "c", "m", "p"]).trimEnd());
		const merged = execFileSync("git", ["-C", dir, "commit-tree", tree, "-p", head, "-p", main, "-m", "merge"], {
			encoding: "utf8",
		}).trim();
		expect(await carries(dir, head, merged)).toBe(true);
	});

	test("does not carry a merge listing the PR's links first in one file and the base's in another", async () => {
		const pr = (name: string) => quest("First.\n\nSecond.", ["a", "b", "c", name]);
		const dir = repository();
		commit(dir, {
			".gitattributes": ATTRIBUTES,
			"quest/x.md": quest("First.\n\nSecond.", ["a", "b", "c"]),
			"quest/y.md": quest("First.\n\nSecond.", ["a", "b", "c"]),
		});
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "quest/x.md": pr("p"), "quest/y.md": pr("p") });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/x.md": pr("m"), "quest/y.md": pr("m") });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir, true)).toBe(true);
		writeFileSync(join(dir, "quest/y.md"), quest("First.\n\nSecond.", ["a", "b", "c", "m", "p"]));
		const merged = conclude(dir);
		expect(git(dir, "show", "HEAD:quest/x.md")).toBe(quest("First.\n\nSecond.", ["a", "b", "c", "p", "m"]).trimEnd());
		expect(await carries(dir, head, merged)).toBe(false);
	});

	test("does not carry a merge no one way of merging explains: the driver's on one file, merge-ort's on another", async () => {
		// Merge-file's Myers merge settles the first and conflicts on the second; merge-ort's does the opposite.
		const [o1, b1, t1] = ["c\n\nc\n", "}\nc\nc\n", "c\nc\n}\n"];
		const [o2, b2, t2] = ["x\n}\n}\n\na\nb\n\n\n", "x\n}\n}\nb\n\nb\n\n", "}\n}\n}\nb\n\n\n"];
		const dir = repository();
		commit(dir, { ".gitattributes": ATTRIBUTES, "quest/a.md": b1, "quest/b.md": b2 });
		git(dir, "switch", "-q", "-c", "pr");
		const head = commit(dir, { "quest/a.md": o1, "quest/b.md": o2 });
		git(dir, "switch", "-q", "main");
		commit(dir, { "quest/a.md": t1, "quest/b.md": t2 });
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(false);
		writeFileSync(join(dir, "quest/a.md"), mergeFile(o1, b1, t1)!);
		// Without the driver, git merges the second cleanly.
		git(dir, "config", "--unset", "merge.quest.driver");
		const plain = spawnSync("git", ["-C", dir, "merge-tree", "--write-tree", "pr", "main"], { encoding: "utf8" });
		const shown = execFileSync("git", ["-C", dir, "show", `${plain.stdout.split("\n")[0]}:quest/b.md`]);
		writeFileSync(join(dir, "quest/b.md"), shown);
		conclude(dir);
		expect(await carries(dir, head)).toBe(false);
	});

	test("does not carry across a link-list conflict resolved otherwise, or without the quest driver", async () => {
		const ours = quest("First.\n\nSecond.", ["a", "b", "x", "c"]);
		const theirs = quest("First.\n\nSecond.", ["a", "c"]);
		for (const attributes of [ATTRIBUTES, "* text=auto eol=lf\n"]) {
			const { dir, head } = diverged(ours, theirs, attributes);
			git(dir, "config", "--unset", "merge.quest.driver");
			expect(mergeMain(dir)).toBe(false);
			writeFileSync(join(dir, "quest/x.md"), quest("First.\n\nSecond.", ["a", "c", "x"]));
			conclude(dir);
			expect(await carries(dir, head)).toBe(false);
		}
		// Resolved as the driver would, but on a path no attribute gives the driver.
		const { dir, head } = diverged(ours, theirs, "* text=auto eol=lf\n");
		expect(mergeMain(dir)).toBe(false);
		writeFileSync(join(dir, "quest/x.md"), quest("First.\n\nSecond.", ["a", "x", "c"]));
		conclude(dir);
		expect(await carries(dir, head)).toBe(false);
	});
});
