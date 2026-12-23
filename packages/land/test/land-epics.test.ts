// A base that opts in through `[land] prune_empty_epics` lands sibling PRs that each finish one of a grouping epic's
// last quests without leaving its unsized README behind.

import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { MergeWorktree, mergeBase } from "../src/land";
import { questOnPath } from "./land-shared";

questOnPath();

const OPT_IN = "[land]\nprune_empty_epics = true\n";
const QUEST = (title: string) => `# [S] ${title}\n\n## Goal\n\n${title}.\n`;
const GROUP = "# Group\n\n## Goal\n\nGroup.\n\n## Plan\n\nShared decisions.\n";
/** Links to the group from prose and a list, beside a link that does not resolve, which stays for `quest check`. */
const A =
	"# [S] A\n\n## Goal\n\nAfter [Group](/quest/m0/group/README.md) and [Typo](/quest/m0/typo.md).\n\n" +
	"## Related\n\n- [Group](/quest/m0/group/README.md) - group\n- [B](/quest/m0/b.md) - b\n";

/**
 * A base holding the grouping epic `group` with `x` and `y`, the nested `outer/inner` holding `z`, and a PR branched
 * from it per edit, each named by its key.
 */
function history(base: Record<string, string | null>, pulls: Record<string, Record<string, string | null>>) {
	const root = repository();
	const start = commit(root, {
		".gitattributes": "quest/** merge=quest\n",
		"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
		"quest/m0/README.md": "# M0\n\n## Goal\n\nA milestone.\n",
		"quest/m0/a.md": A,
		"quest/m0/b.md": QUEST("B"),
		"quest/m0/group/README.md": GROUP,
		"quest/m0/group/x.md": QUEST("X"),
		"quest/m0/group/y.md": QUEST("Y"),
		"quest/m0/outer/README.md": "# Outer\n\n## Goal\n\nOuter.\n",
		"quest/m0/outer/inner/README.md": "# Inner\n\n## Goal\n\nInner.\n",
		"quest/m0/outer/inner/z.md": QUEST("Z"),
		...base,
	});
	const heads: Record<string, string> = {};
	for (const [name, files] of Object.entries(pulls)) {
		git(root, "switch", "-q", "-c", name, start);
		heads[name] = commit(root, files, name);
	}
	git(root, "switch", "-q", "main");
	return { root, base: start, heads };
}

/** Merge each head in turn onto `base` as a candidate does, committing each result; returns each merge and the tip. */
function candidate(root: string, base: string, heads: string[]) {
	const worktree = new MergeWorktree(root, base);
	const merges: { pruned: string[]; emptied: string[] }[] = [];
	let tip = base;
	try {
		for (const head of heads) {
			const merged = worktree.merge(head, tip);
			if ("reason" in merged) throw new Error(merged.detail);
			merges.push({ pruned: merged.pruned, emptied: merged.emptied });
			tip = git(root, "commit-tree", merged.tree, "-p", tip, "-m", "pick");
		}
	} finally {
		worktree.close();
	}
	return { merges, tip };
}

const quests = (root: string, commit: string) =>
	git(root, "ls-tree", "-r", "--name-only", commit, "--", "quest").split("\n");
const show = (root: string, commit: string, path: string) => git(root, "show", `${commit}:${path}`);

const FINISH = {
	x: { "quest/m0/group/x.md": null },
	y: { "quest/m0/group/y.md": null },
};

describe("emptied grouping epics", () => {
	for (const order of [
		["x", "y"],
		["y", "x"],
	]) {
		test(`a base opting in removes the epic its sibling PRs empty, finishing ${order.join(" then ")}`, () => {
			const { root, base, heads } = history({ "quest.toml": OPT_IN }, FINISH);
			const { merges, tip } = candidate(
				root,
				base,
				order.map((name) => heads[name]!),
			);
			expect(merges).toEqual([
				{ pruned: [], emptied: [] },
				{ pruned: ["quest/m0/a.md"], emptied: ["quest/m0/group/README.md"] },
			]);
			expect(quests(root, tip)).toEqual([
				"quest/README.md",
				"quest/m0/README.md",
				"quest/m0/a.md",
				"quest/m0/b.md",
				"quest/m0/outer/README.md",
				"quest/m0/outer/inner/README.md",
				"quest/m0/outer/inner/z.md",
			]);
			// Links to the group go as `quest rm` drops them; the unrelated broken link stays visible.
			expect(show(root, tip, "quest/m0/a.md")).toBe(
				"# [S] A\n\n## Goal\n\nAfter Group and [Typo](/quest/m0/typo.md).\n\n## Related\n\n- [B](/quest/m0/b.md) - b",
			);
			// Applying it again changes nothing.
			const again = candidate(root, tip, [heads[order[1]!]!]);
			expect(again.merges).toEqual([{ pruned: [], emptied: [] }]);
			expect(git(root, "rev-parse", `${again.tip}^{tree}`)).toBe(git(root, "rev-parse", `${tip}^{tree}`));
		});
	}

	test("off by default, and a PR's own quest.toml cannot turn it on", () => {
		const { root, base, heads } = history({}, { x: FINISH.x, y: { ...FINISH.y, "quest.toml": OPT_IN } });
		const { merges, tip } = candidate(root, base, [heads.x!, heads.y!]);
		expect(merges.map((merge) => merge.emptied)).toEqual([[], []]);
		expect(show(root, tip, "quest/m0/group/README.md")).toBe(GROUP.trim());
		expect(show(root, tip, "quest/m0/a.md")).toBe(A.trim());
	});

	test("a linked milestone with an open prerequisite remains required", () => {
		const requires = "# [S] Wait\n\n## Goal\n\nWait.\n\n## Required\n\n- [M1](/quest/m1/README.md)\n";
		const { root } = history(
			{
				"quest.toml": OPT_IN,
				"m1.md": "# M1\n\n## Goal\n\nWork.\n\n## Required\n\n- [B](/quest/m0/b.md)\n",
				"quest/m2/README.md": "# M2\n\n## Goal\n\nLater.\n",
				"quest/m2/wait.md": requires,
			},
			{},
		);
		renameSync(join(root, "quest/m0/README.md"), join(root, "m0.md"));
		symlinkSync("../../m0.md", join(root, "quest/m0/README.md"));
		mkdirSync(join(root, "quest/m1"));
		symlinkSync("../../m1.md", join(root, "quest/m1/README.md"));
		const base = commit(root, {});
		const head = commit(root, { ...FINISH.x, ...FINISH.y });
		const { tip } = candidate(root, base, [head]);
		expect(show(root, tip, "quest/m2/wait.md")).toBe(requires.trim());
		expect(quests(root, tip)).not.toContain("quest/m0/group/README.md");
	});

	test("a nested cascade removes each emptied level up to the milestone", () => {
		const { root, base, heads } = history({ "quest.toml": OPT_IN }, { z: { "quest/m0/outer/inner/z.md": null } });
		const { merges, tip } = candidate(root, base, [heads.z!]);
		expect(merges[0]!.emptied).toEqual(["quest/m0/outer/README.md", "quest/m0/outer/inner/README.md"]);
		expect(quests(root, tip).filter((path) => path.includes("outer"))).toEqual([]);
		expect(show(root, tip, "quest/m0/README.md")).toBe("# M0\n\n## Goal\n\nA milestone.");
	});

	test("an epic whose only prerequisite is another emptied epic goes with it", () => {
		// Each PR finishes one child of both epics, so each passes alone; together they empty both.
		const { root, base, heads } = history(
			{
				"quest.toml": OPT_IN,
				"quest/m0/first/README.md":
					"# First\n\n## Goal\n\nFirst.\n\n## Required\n\n- [Second](/quest/m0/second/README.md) - second\n",
				"quest/m0/first/p.md": QUEST("P"),
				"quest/m0/first/r.md": QUEST("R"),
				"quest/m0/second/README.md": "# Second\n\n## Goal\n\nSecond.\n",
				"quest/m0/second/q.md": QUEST("Q"),
				"quest/m0/second/s.md": QUEST("S"),
			},
			{
				one: { "quest/m0/first/p.md": null, "quest/m0/second/q.md": null },
				two: { "quest/m0/first/r.md": null, "quest/m0/second/s.md": null },
			},
		);
		const { merges, tip } = candidate(root, base, [heads.one!, heads.two!]);
		expect(merges.map((merge) => merge.emptied)).toEqual([
			[],
			["quest/m0/first/README.md", "quest/m0/second/README.md"],
		]);
		expect(quests(root, tip).filter((path) => path.includes("first") || path.includes("second"))).toEqual([]);
	});

	test("a child another pick added, or a sized README, keeps the epic", () => {
		const added = history(
			{ "quest.toml": OPT_IN },
			{
				...FINISH,
				replace: { ...FINISH.y, "quest/m0/group/w.md": QUEST("W") },
				w: { "quest/m0/group/w.md": QUEST("W") },
			},
		);
		for (const order of [
			["w", "x", "y"],
			["x", "replace"],
		]) {
			const kept = candidate(
				added.root,
				added.base,
				order.map((name) => added.heads[name]!),
			);
			expect(show(added.root, kept.tip, "quest/m0/group/README.md")).toBe(GROUP.trim());
			expect(show(added.root, kept.tip, "quest/m0/group/w.md")).toBe(QUEST("W").trim());
			expect(show(added.root, kept.tip, "quest/m0/a.md")).toBe(A.trim());
		}

		// A sized README is the epic's own final work, ready once its children finish.
		const sized = "# [M] Group\n\n## Goal\n\nShip the group.\n";
		const final = history({ "quest.toml": OPT_IN, "quest/m0/group/README.md": sized }, FINISH);
		const ready = candidate(final.root, final.base, [final.heads.x!, final.heads.y!]);
		expect(ready.merges.map((merge) => merge.emptied)).toEqual([[], []]);
		expect(show(final.root, ready.tip, "quest/m0/group/README.md")).toBe(sized.trim());
	});

	test("a README malformed as staged stays for `quest check` in a batch and a recovery merge alike", () => {
		// Recovery's `quest check --fix` would promote the heading; the batch leaves it as written.
		const misleveled = "# Group\n\n## Goal\n\nGroup.\n\n### Plan\n\nShared decisions.\n";
		const { root, base, heads } = history({ "quest.toml": OPT_IN, "quest/m0/group/README.md": misleveled }, FINISH);
		const batch = candidate(root, base, [heads.x!, heads.y!]);
		expect(batch.merges.map((merge) => merge.emptied)).toEqual([[], []]);
		expect(show(root, batch.tip, "quest/m0/group/README.md")).toBe(misleveled.trim());
		const landed = candidate(root, base, [heads.x!]).tip;
		const merged = mergeBase(root, heads.y!, landed);
		if ("reason" in merged) throw new Error(merged.detail);
		expect(merged.emptied).toEqual([]);
		expect(quests(root, merged.head)).toContain("quest/m0/group/README.md");
	});

	test("merging the base into a dropped PR removes the epic the base's finish emptied", () => {
		const { root, base, heads } = history({ "quest.toml": OPT_IN }, FINISH);
		const landed = candidate(root, base, [heads.x!]).tip;
		const merged = mergeBase(root, heads.y!, landed);
		if ("reason" in merged) throw new Error(merged.detail);
		expect(merged.emptied).toEqual(["quest/m0/group/README.md"]);
		expect(quests(root, merged.head)).not.toContain("quest/m0/group/README.md");
		expect(git(root, "show", "-s", "--format=%B", merged.head)).toContain(
			"Remove the emptied epics quest/m0/group/README.md.",
		);
	});
});
