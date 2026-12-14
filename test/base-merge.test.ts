// The core's check that a head only merged the base since a review, against real merges and git's own.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { localHistory } from "../packages/cli/src/local-history";
import { BaseMerges, merge, render } from "../packages/core/src/core";
import { GitHubReader } from "../packages/core/src/github/client";
import { history } from "../packages/core/src/github/history";
import { commit, git, gitHistory, gitRoutes, repository } from "./git-history";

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

const carries = (dir: string, reviewed: string, head = git(dir, "rev-parse", "HEAD")) =>
	new BaseMerges(gitHistory(dir), head).reaches(reviewed);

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
		expect(merge(ours, base, theirs).every((chunk) => Array.isArray(chunk))).toBe(false);
		const { dir, head, clean } = merged(ours, base, theirs);
		expect(clean).toBe(true);
		expect(await carries(dir, head)).toBe(true);
	});

	test("does not carry a conflict git's histogram merge left, resolved as Myers would have merged it", async () => {
		const [ours, base, theirs] = ["c\n\nc\n", "}\nc\nc\n", "c\nc\n}\n"];
		const myers = merge(ours, base, theirs);
		expect(myers.every((chunk) => Array.isArray(chunk))).toBe(true);
		const { dir, head, clean } = merged(ours, base, theirs);
		expect(clean).toBe(false);
		writeFileSync(join(dir, "a.txt"), render(myers, 7, false));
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

	test("across a clean merge the base renamed a file in, which a per-path merge cannot follow", async () => {
		const { dir, reviewed: head } = reviewed();
		git(dir, "switch", "-q", "main");
		git(dir, "mv", "a.txt", "moved.txt");
		commit(dir, {});
		git(dir, "switch", "-q", "pr");
		expect(mergeMain(dir)).toBe(true);
		expect(await carries(dir, head)).toBe(false);
	});

	test("across a clean merge of a file whose attributes name another merge", async () => {
		for (const attributes of [
			"a.txt -merge\n",
			"*.txt merge=union\n",
			"a.txt binary\n",
			"[attr]m merge=x\n* m\n",
		]) {
			const { dir, reviewed: head } = reviewed();
			git(dir, "switch", "-q", "main");
			commit(dir, { ".gitattributes": attributes });
			git(dir, "switch", "-q", "pr");
			commit(dir, { ".gitattributes": attributes });
			// Committed on both sides, so git reads them whichever tree it reads; the merge then takes the line merge.
			mergeMain(dir, true);
			writeFileSync(join(dir, "a.txt"), lines({ 5: "ours", 7: "theirs" }));
			conclude(dir);
			expect(await carries(dir, head)).toBe(false);
		}
	});
});

describe("GitHub's merge base", () => {
	const github = (dir: string, checkout?: string, calls: string[] = []) => {
		const routes = gitRoutes(dir);
		return new GitHubReader({
			readToken: "token",
			localHistory: checkout === undefined ? undefined : localHistory(checkout),
			quota: "wait",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: async (url, init) => {
				calls.push(new URL(String(url)).pathname);
				return (
					(await routes(new URL(String(url)), init)) ??
					Response.json({ message: "Not Found" }, { status: 404 })
				);
			},
		});
	};
	const pr = { owner: "example", repo: "project", number: 1, base: "main" };

	test("reads local objects byte for byte and asks GitHub for misses and a stale base", async () => {
		const dir = repository();
		const head = commit(dir, {
			"d/a": "a",
			bytes: new Uint8Array([0, 255, 10]),
		});
		const calls: string[] = [];
		const read = history(github(dir, dir, calls), { ...pr, baseSha: head });
		const expected = gitHistory(dir);
		const { tree } = await expected.commit(head);
		const entries = await expected.tree(tree);
		const blob = entries.get("bytes")!.oid;
		expect(await read.commit(head)).toEqual(await expected.commit(head));
		expect(await read.tree(tree)).toEqual(entries);
		expect(await read.blob(blob)).toEqual(await expected.blob(blob));
		expect(await read.onBase(head)).toBe(true);
		expect(calls).toEqual([]);
		const remote = history(github(dir, repository(), calls), pr);
		expect(await remote.commit(head)).toEqual(await expected.commit(head));
		expect(await remote.tree(tree)).toEqual(entries);
		expect(await remote.blob(blob)).toEqual(await expected.blob(blob));
		expect(await remote.mergeBase(head, head)).toBe(head);
		const tip = commit(dir, {});
		git(dir, "branch", "stale", head);
		expect(
			await history(github(dir, dir, calls), {
				...pr,
				base: "stale",
				baseSha: tip,
			}).onBase(tip),
		).toBe(false);
		expect(calls).toHaveLength(5);
	});

	test("is one GitHub names when it is the only one, and none when the parents have several", async () => {
		const dir = repository();
		const root = commit(dir, { "a.txt": "a\n" });
		git(dir, "switch", "-q", "-c", "left");
		const left = commit(dir, { "l.txt": "l\n" });
		git(dir, "switch", "-q", "-c", "right", root);
		const right = commit(dir, { "r.txt": "r\n" });
		const reader = history(github(dir), pr);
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
		// The checkout alone also distinguishes one merge base from several.
		const calls: string[] = [];
		const local = history(github(dir, dir, calls), { ...pr, baseSha: root });
		expect(await local.mergeBase(left, right)).toBe(root);
		expect(await local.mergeBase(crossed, left)).toBe(left);
		expect(await local.mergeBase(crossed, other)).toBeNull();
		expect(await local.onBase(root)).toBe(true);
		expect(await local.onBase(right)).toBe(false);
		expect(calls).toEqual([]);
	});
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
		expect(git(dir, "show", "HEAD:quest/x.md")).toBe(
			quest("First.\n\nSecond.", ["a", "b", "c", "p", "m"]).trimEnd(),
		);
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
		writeFileSync(join(dir, "quest/a.md"), render(merge(o1, b1, t1), 7, false));
		writeFileSync(join(dir, "quest/b.md"), render(merge(o2, b2, t2, "ort"), 7, false));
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

const WORDS = ["", "a", "b", "c", "d", "}", "- [x](/quest/x.md)"];
const PATHS = ["a", "b", "c", "d/e", "d/f"];

/** Random file contents, null for an absent file. */
function file(next: (n: number) => number): string | null {
	if (next(6) === 0) return null;
	const words = Array.from({ length: next(8) }, () => WORDS[next(WORDS.length)]!);
	return words.join("\n") + (next(4) === 0 ? "" : "\n");
}

/** `base` with a few random edits: a file rewritten, edited by lines, added, deleted, or made executable. */
function edit(next: (n: number) => number, base: Record<string, string | null>): Record<string, string | null> {
	const out = { ...base };
	for (const path of PATHS) {
		const op = next(5);
		if (op === 0) out[path] = file(next);
		else if (op === 1 && out[path]) {
			const words = out[path]!.split("\n");
			words.splice(next(words.length), next(2), WORDS[next(WORDS.length)]!);
			out[path] = words.join("\n");
		}
	}
	return out;
}

/** Files, null for an absent one, and the paths among them that are executable. */
type Snapshot = { files: Record<string, string | null>; exec: Set<string> };

/** A `git fast-import` commit on `ref`, marked `mark`, of `tree` lines on `parents` (marks or commit ids). */
function fastCommit(ref: string, mark: number, parents: string[], tree: string[]): string {
	return [
		`commit ${ref}`,
		`mark :${mark}`,
		"committer Quest test <test@example.invalid> 0 +0000",
		"data 6",
		"commit",
		...parents.map((parent, i) => `${i === 0 ? "from" : "merge"} ${parent}`),
		...tree,
		"",
	].join("\n");
}

/** The tree lines that make a commit's tree `snapshot`. */
function snapshotTree({ files, exec }: Snapshot): string[] {
	return [
		"deleteall",
		...PATHS.filter((path) => files[path] != null).flatMap((path) => [
			`M ${exec.has(path) ? "100755" : "100644"} inline ${path}`,
			`data ${Buffer.byteLength(files[path]!)}`,
			files[path]!,
		]),
	];
}

/** Runs one `git fast-import` of `commits`; each mark's commit id. */
function fastImport(dir: string, commits: string[]): Map<string, string> {
	const marks = join(dir, ".git", "marks");
	execFileSync("git", ["-C", dir, "fast-import", "--quiet", `--export-marks=${marks}`], {
		input: commits.join(""),
		stdio: ["pipe", "ignore", "inherit"],
	});
	return new Map(
		readFileSync(marks, "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ") as [string, string]),
	);
}

test("judges a merge clean exactly when git merges its parents, without renames, into its tree", async () => {
	// One repository for every history, each written, merged, and committed for all seeds in one process: seed `s`
	// roots its own history, its base side on `base-<s>`.
	const dir = repository();
	const seeds = Array.from({ length: 60 }, (_, i) => i + 1);
	const written = fastImport(
		dir,
		seeds.flatMap((seed) => {
			const next = random(seed);
			const base = Object.fromEntries(PATHS.map((path) => [path, file(next)]));
			const execs = () => new Set(PATHS.filter(() => next(6) === 0));
			const side = (): Snapshot => ({ files: edit(next, base), exec: execs() });
			const [ours, theirs] = [side(), side()];
			const root = `:${3 * seed}`;
			return [
				fastCommit(`refs/heads/root-${seed}`, 3 * seed, [], snapshotTree({ files: base, exec: new Set() })),
				fastCommit(`refs/heads/pr-${seed}`, 3 * seed + 1, [root], snapshotTree(ours)),
				fastCommit(`refs/heads/base-${seed}`, 3 * seed + 2, [root], snapshotTree(theirs)),
			];
		}),
	);
	const parents = seeds.map((seed) => ({
		ours: written.get(`:${3 * seed + 1}`)!,
		theirs: written.get(`:${3 * seed + 2}`)!,
	}));
	// Each merge's status (1 clean, 0 conflicted), its tree, its conflicted paths, and an empty field.
	const merged = execFileSync(
		"git",
		["-C", dir, "merge-tree", "--stdin", "--name-only", "--no-messages", "-X", "no-renames"],
		{ input: parents.map(({ ours, theirs }) => `${ours} ${theirs}\n`).join(""), encoding: "utf8" },
	).split("\0");
	const merges = parents.map(() => {
		const [status, tree] = merged.splice(0, 2);
		merged.splice(0, merged.indexOf("") + 1);
		return { clean: status === "1", tree: tree! };
	});
	expect(merged).toEqual([""]);
	// Git's own merge, conflicted or not, and each parent's tree taken whole, each committed on the parents.
	const objects = gitHistory(dir);
	const cases = await Promise.all(
		seeds.map(async (seed, i) => {
			const { ours, theirs } = parents[i]!;
			const candidates = {
				merge: merges[i]!.tree,
				ours: (await objects.commit(ours)).tree,
				theirs: (await objects.commit(theirs)).tree,
			};
			return Object.entries(candidates).map(([name, tree]) => ({ seed, name, tree }));
		}),
	);
	const heads = fastImport(
		dir,
		cases.flat().map(({ seed, name, tree }, mark) => {
			const { ours, theirs } = parents[seed - 1]!;
			return fastCommit(`refs/heads/head-${seed}-${name}`, mark + 1, [ours, theirs], [`M 040000 ${tree} ""`]);
		}),
	);
	for (const [mark, { seed, name, tree }] of cases.flat().entries()) {
		const { ours } = parents[seed - 1]!;
		const { clean, tree: mergedTree } = merges[seed - 1]!;
		const head = heads.get(`:${mark + 1}`)!;
		const reached = await new BaseMerges(gitHistory(dir, `base-${seed}`), head).reaches(ours);
		expect(reached, `seed ${seed}, the ${name} tree`).toBe(clean && tree === mergedTree);
	}
	// The histories cover both outcomes.
	expect(merges.filter(({ clean }) => clean).length).toBeGreaterThan(5);
	expect(merges.filter(({ clean }) => !clean).length).toBeGreaterThan(5);
});
