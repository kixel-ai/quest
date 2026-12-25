// The check that a head only merged the base since a review, against real merges.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git, gitRoutes } from "@kixel-ai/quest-core/test/git-history";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { history } from "@kixel-ai/quest-github/history";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { baseMergeReaches, tokenFetch } from "../src/pr/base-merge";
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
