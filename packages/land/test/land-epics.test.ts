// Sibling PRs that each finish one of a grouping epic's last quests land without leaving its unsized README behind,
// unless the base opts out through `[land] prune_empty_epics`.

import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { repository } from "@kixel-ai/quest-cli/test/quest-repository";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { MergeWorktree, mergeBase } from "../src/land";
import { questOnPath } from "./land-shared";

questOnPath();

const OPT_OUT = "[land]\nprune_empty_epics = false\n";
const QUEST = (title: string) => `# [S] ${title}\n\n## Goal\n\n${title}.\n`;
const GROUP = "# Group\n\n## Goal\n\nGroup.\n\n## Plan\n\nShared decisions.\n";
/** Links to the group from prose and a list, beside a link that does not resolve, which stays for `quest check`. */
const A =
	"# [S] A\n\n## Goal\n\nAfter [Group](/quest/m0/group/README.md) and [Typo](/quest/m0/typo.md).\n\n" +
	"## Related\n\n- [Group](/quest/m0/group/README.md) - group\n- [B](/quest/m0/b.md) - b\n";

/**
 * A base holding the grouping epic `group` with `x` and `y`, plus `links` from paths to symlink targets, and a PR
 * branched from it per edit, each named by its key.
 */
function history(
	base: Record<string, string | null>,
	pulls: Record<string, Record<string, string | null>>,
	links: Record<string, string> = {},
) {
	const root = repository();
	for (const [path, target] of Object.entries(links)) {
		mkdirSync(join(root, dirname(path)), { recursive: true });
		symlinkSync(target, join(root, path));
	}
	const start = commit(root, {
		".gitattributes": "quest/** merge=quest\n",
		"quest/README.md": "# Quests\n\n## Goal\n\nRoot.\n",
		"quest/m0/README.md": "# M0\n\n## Goal\n\nA milestone.\n",
		"quest/m0/a.md": A,
		"quest/m0/b.md": QUEST("B"),
		"quest/m0/group/README.md": GROUP,
		"quest/m0/group/x.md": QUEST("X"),
		"quest/m0/group/y.md": QUEST("Y"),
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
	test("prunes links introduced by the other side, keeps untouched links, and rewrites a base move", () => {
		const linked = (title: string, target: string) =>
			`${QUEST(title)}\n## Related\n\n- [Q](/quest/m0/${target}.md) - q\n`;
		const first = history(
			{
				"quest/m0/q.md": QUEST("Q"),
				"quest/m0/z.md": linked("Z", "q"),
			},
			{ drop: { "quest/m0/q.md": null } },
		);
		git(first.root, "switch", "-q", "main");
		commit(first.root, { "quest/m0/y.md": linked("Y", "q") });
		const dropped = candidate(first.root, git(first.root, "rev-parse", "HEAD"), [first.heads.drop!]);
		expect(show(first.root, dropped.tip, "quest/m0/y.md")).not.toContain("/quest/m0/q.md");
		expect(show(first.root, dropped.tip, "quest/m0/z.md")).toBe(linked("Z", "q").trim());

		const moved = history({ "quest/m0/q.md": QUEST("Q") }, { add: { "quest/m0/y.md": linked("Y", "q") } });
		git(moved.root, "switch", "-q", "main");
		git(moved.root, "mv", "quest/m0/q.md", "quest/m0/q2.md");
		commit(moved.root, {});
		const renamed = candidate(moved.root, git(moved.root, "rev-parse", "HEAD"), [moved.heads.add!]);
		expect(show(moved.root, renamed.tip, "quest/m0/y.md")).toContain("/quest/m0/q2.md");
	});

	test("a similar quest added in a different commit does not inherit a finished quest's links", () => {
		const { root, heads } = history(
			{ "quest/m0/q.md": QUEST("Q") },
			{ add: { "quest/m0/y.md": `${QUEST("Y")}\n## Related\n\n- [Q](/quest/m0/q.md) - q\n` } },
		);
		commit(root, { "quest/m0/q2.md": QUEST("Q") });
		const base = commit(root, { "quest/m0/q.md": null });
		expect(git(root, "diff", "-M", "--name-status", `${heads.add}...${base}`)).toContain("R100");
		const merged = candidate(root, base, [heads.add!]);
		expect(show(root, merged.tip, "quest/m0/y.md")).toBe(QUEST("Y").trim());
	});

	test.each(["move", "deletion"])("follows a %s in a document the base also moved", (kind) => {
		const linked = `${QUEST("Y")}\n## Related\n\n- [X](/quest/m0/group/x.md) - x\n`;
		const { root, heads } = history({}, { edit: { "quest/m0/group/y.md": linked } });
		git(root, "mv", "quest/m0/group", "quest/m0/moved");
		const base = commit(root, kind === "move" ? {} : { "quest/m0/moved/x.md": null });
		const merged = candidate(root, base, [heads.edit!]);
		expect(show(root, merged.tip, "quest/m0/moved/y.md")).toBe(
			kind === "move" ? linked.replace("group/x", "moved/x").trim() : QUEST("Y").trim(),
		);
	});

	test("moving a quest into the epic that requires it drops the redundant prerequisite", () => {
		const { root, heads } = history(
			{ "quest/m0/q.md": QUEST("Q") },
			{ edit: { "quest/m0/group/README.md": `${GROUP}\n## Required\n\n- [Q](/quest/m0/q.md)\n` } },
		);
		git(root, "mv", "quest/m0/q.md", "quest/m0/group/q.md");
		const merged = candidate(root, commit(root, {}), [heads.edit!]);
		expect(show(root, merged.tip, "quest/m0/group/README.md")).toBe(GROUP.trim());
	});

	test("merging removes the epic its sibling PRs empty, and the epic that only waited on it", () => {
		const waits = "# [S] Wait\n\n## Goal\n\nWait.\n\n## Required\n\n- [M1](/quest/m1/README.md)\n";
		const { root, base, heads } = history(
			{
				"quest/m0/first/README.md":
					"# First\n\n## Goal\n\nFirst.\n\n## Required\n\n- [Group](/quest/m0/group/README.md) - group\n",
				"quest/m0/first/p.md": QUEST("P"),
				// A linked milestone whose own prerequisite is open, so links to it stay.
				"m1.md": "# M1\n\n## Goal\n\nWork.\n\n## Required\n\n- [B](/quest/m0/b.md)\n",
				"quest/m2/README.md": "# M2\n\n## Goal\n\nLater.\n",
				"quest/m2/wait.md": waits,
			},
			{ x: FINISH.x, y: { ...FINISH.y, "quest/m0/first/p.md": null } },
			{ "quest/m1/README.md": "../../m1.md" },
		);
		const { merges, tip } = candidate(root, base, [heads.x!, heads.y!]);
		expect(merges).toEqual([
			{ pruned: [], emptied: [] },
			{ pruned: ["quest/m0/a.md"], emptied: ["quest/m0/first/README.md", "quest/m0/group/README.md"] },
		]);
		expect(quests(root, tip)).toEqual([
			"quest/README.md",
			"quest/m0/README.md",
			"quest/m0/a.md",
			"quest/m0/b.md",
			"quest/m1/README.md",
			"quest/m2/README.md",
			"quest/m2/wait.md",
		]);
		expect(show(root, tip, "quest/m2/wait.md")).toBe(waits.trim());
		// Links to the group go as `quest rm` drops them; the unrelated broken link stays visible.
		expect(show(root, tip, "quest/m0/a.md")).toBe(
			"# [S] A\n\n## Goal\n\nAfter Group and [Typo](/quest/m0/typo.md).\n\n## Related\n\n- [B](/quest/m0/b.md) - b",
		);
		// Applying it again changes nothing.
		const again = candidate(root, tip, [heads.y!]);
		expect(again.merges).toEqual([{ pruned: [], emptied: [] }]);
		expect(git(root, "rev-parse", `${again.tip}^{tree}`)).toBe(git(root, "rev-parse", `${tip}^{tree}`));
	});

	test("a PR's own quest.toml cannot turn pruning off", () => {
		const { root, base, heads } = history({}, { x: { ...FINISH.x, "quest.toml": OPT_OUT }, y: FINISH.y });
		const { merges } = candidate(root, base, [heads.x!, heads.y!]);
		expect(merges.map((merge) => merge.emptied)).toEqual([[], ["quest/m0/group/README.md"]]);
	});

	test.each([
		["opts out", OPT_OUT, null],
		["includes a manifest it lacks", '[repo]\ninclude = ["ci/quest.toml"]\n', null],
		["has a quest.toml that does not parse", `${OPT_OUT}unknown = 1\n`, "[land]\nprune_empty_epics = true\n"],
	])("a base that %s keeps the README, whatever a PR's own quest.toml says", (_, manifest, own) => {
		const { root, base, heads } = history(
			{ "quest.toml": manifest },
			{ x: FINISH.x, y: { ...FINISH.y, "quest.toml": own } },
		);
		const { merges, tip } = candidate(root, base, [heads.x!, heads.y!]);
		expect(merges.map((merge) => merge.emptied)).toEqual([[], []]);
		expect(show(root, tip, "quest/m0/group/README.md")).toBe(GROUP.trim());
		expect(show(root, tip, "quest/m0/a.md")).toBe(A.trim());
	});

	test("a README malformed as staged stays for `quest check` in a batch and a recovery merge alike", () => {
		// Recovery's `quest check --fix` would promote the heading; the batch leaves it as written.
		const misleveled = "# Group\n\n## Goal\n\nGroup.\n\n### Plan\n\nShared decisions.\n";
		const { root, base, heads } = history({ "quest/m0/group/README.md": misleveled }, FINISH);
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
		const { root, base, heads } = history({}, FINISH);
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
