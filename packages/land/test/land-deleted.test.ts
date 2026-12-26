// Recovery keeps a quest's deletion over link edits to it, which bulk prunes and parallel quest edits leave behind.

import { describe, expect, test } from "bun:test";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { MergeWorktree, mergeBase } from "../src/land";
import { type Generation, generation } from "../src/land-generated";
import { questOnPath } from "./land-shared";

questOnPath();

const X = "quest/m0/x.md";
const Y = "quest/m0/y.md";
const quest = (title: string, goal: string, ...links: string[]) =>
	`# [S] ${title}\n\n## Goal\n\n${goal}\n${links.length ? `\n## Related\n\n${links.join("\n")}\n` : ""}`;
const DOC = "docs/guide.md";
const TO_X = "- [X](/quest/m0/x.md) - x";
const TO_Y = "- [Y](/quest/m0/y.md) - y";
const TO_Z = "- [Z](/quest/m0/z.md) - z";
const START = {
	".gitattributes": "quest/** merge=quest\n",
	"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
	"quest/m0/README.md": "# M0\n\n## Goal\n\nA milestone.\n",
	[X]: quest("X", "Do x, which takes a while to explain in full.", TO_Y, TO_Z),
	[Y]: quest("Y", "Do y.", TO_X, TO_Z),
	"quest/m0/z.md": quest("Z", "Do z."),
	[DOC]: quest("X", "Do x, which takes a while to explain in full.", TO_Y, TO_Z),
	"code.txt": "one\n",
};
/** X with the link to Y dropped. */
const RELINKED = quest("X", "Do x, which takes a while to explain in full.", TO_Z);

type Files = Record<string, string | null>;

/** A PR and a base that moved on since it branched. */
function history(pr: Files, main: Files, start: Files = {}) {
	const root = repository();
	commit(root, { ...START, ...start });
	git(root, "switch", "-q", "-c", "pr");
	const head = commit(root, pr, "pr");
	git(root, "switch", "-q", "main");
	return { root, head, base: commit(root, main, "main") };
}

const paths = (root: string, at: string) => git(root, "ls-tree", "-r", "--name-only", at).split("\n");

describe("a quest one side deleted and the other relinked", () => {
	test.each([
		["base", { [X]: RELINKED, "feature.txt": "new\n" }, { [X]: null }],
		["PR", { [X]: null, "feature.txt": "new\n" }, { [X]: RELINKED }],
	] as const)("stays deleted when the %s deleted it, and links to it are pruned", (_, pr, main) => {
		const { root, head, base } = history(pr, main);
		const merged = mergeBase(root, head, base);
		if ("reason" in merged) throw new Error(merged.detail);
		expect(merged).toMatchObject({ settledDeleted: [X], pruned: [Y], emptied: [] });
		expect(paths(root, merged.head)).not.toContain(X);
		expect(paths(root, merged.head)).toContain("feature.txt");
		expect(git(root, "show", `${merged.head}:${Y}`)).toBe(quest("Y", "Do y.", TO_Z).trim());
		expect(git(root, "rev-parse", `${merged.head}^1`, `${merged.head}^2`).split("\n")).toEqual([head, base]);
		expect(git(root, "show", "-s", "--format=%B", merged.head)).toContain(`Keep the deletion of ${X} over`);
	});

	test("settles every such quest at once", () => {
		const { root, head, base } = history({ [X]: RELINKED, [Y]: null }, { [X]: null, [Y]: quest("Y", "Do y.", TO_Z) });
		expect(mergeBase(root, head, base)).toMatchObject({ settledDeleted: [X, Y] });
	});

	const goal = START[X].replace("a while", "an age");
	test.each<[string, Files, Files]>([
		["Goal", { [X]: goal }, { [X]: null }],
		["Plan", { [X]: `${RELINKED}\n## Plan\n\nSteps.\n` }, { [X]: null }],
		["Closes", { [X]: `${RELINKED}\n## Closes\n\n- [#1](https://github.com/o/r/issues/1)\n` }, { [X]: null }],
		["one of two quests' Goal", { [X]: RELINKED, [Y]: quest("Y", "Do more.") }, { [X]: null, [Y]: null }],
		["code", { [X]: RELINKED, "code.txt": "pr\n" }, { [X]: null, "code.txt": "base\n" }],
		["a document outside quest/", { [X]: RELINKED, [DOC]: RELINKED }, { [X]: null, [DOC]: null }],
		// The index shows a move against a deletion as if the new path had been deleted.
		["the quest's path", { [X]: null, "quest/m1/x.md": RELINKED }, { [X]: null }],
	])("stays a conflict when the PR also changes %s", (_, pr, main) => {
		const { root, head, base } = history(pr, main);
		expect(mergeBase(root, head, base)).toMatchObject({ reason: "merge_conflict" });
	});

	test("stays a conflict beside one git lists no file for, such as a directory rename split", () => {
		const files = (dirs: string[]) =>
			Object.fromEntries(dirs.map((dir, i) => [`${dir}/${i}.txt`, `file ${i}\n`.repeat(20)]));
		const old = files(["old", "old", "old", "old"]);
		const { root, head, base } = history(
			{ [X]: RELINKED, "old/new.txt": "new\n" },
			{
				[X]: null,
				...Object.fromEntries(Object.keys(old).map((path) => [path, null])),
				...files(["a", "a", "b", "b"]),
			},
			old,
		);
		expect(mergeBase(root, head, base)).toMatchObject({ reason: "merge_conflict" });
	});

	test("settles in a queue batch only when the tree it leaves adds no finding", () => {
		const { root, head, base } = history({ [X]: RELINKED, "feature.txt": "new\n" }, { [X]: null });
		git(root, "switch", "-q", "--detach", head);
		const broken = commit(root, { "quest/m0/new.md": "# [S] New\n\nNo goal.\n" }, "broken");
		const worktree = new MergeWorktree(root, base);
		try {
			const merged = worktree.merge(head, base, "batch");
			if ("reason" in merged) throw new Error(merged.detail);
			expect(merged).toMatchObject({ settledDeleted: [X], pruned: [Y] });
			expect(paths(root, merged.tree)).not.toContain(X);
			expect(worktree.merge(broken, base, "batch")).toEqual({
				reason: "merge_conflict",
				detail: `keeping the deletion of ${X} breaks the quest tree`,
			});
			expect(worktree.merge(head, base, "batch")).toMatchObject({ settledDeleted: [X] });
		} finally {
			worktree.close();
		}
	});

	test("stays a conflict in a plain merge", () => {
		const { root, head, base } = history({ [X]: RELINKED }, { [X]: null });
		const worktree = new MergeWorktree(root, base);
		try {
			expect(worktree.merge(head, base)).toMatchObject({ reason: "merge_conflict" });
			// The same worktree then settles it for recovery, and is clean for the next batch.
			expect(worktree.merge(head, base, {})).toMatchObject({ settledDeleted: [X] });
			expect(worktree.merge(head, base)).toMatchObject({ reason: "merge_conflict" });
		} finally {
			worktree.close();
		}
	});

	test("is reported by a generate pass, for its caller to check", () => {
		const { root, head, base } = history(
			{ [X]: RELINKED },
			{ [X]: null },
			{ "quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["true"]\n' },
		);
		expect(generation(root, head, base) as Generation).toMatchObject({ settledDeleted: [X], parents: [head, base] });
	});
});
