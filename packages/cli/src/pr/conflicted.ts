// Merging with git alone, apart from `land.ts`, so `quest check` never loads the GitHub client.

import { git } from "../sys/git";

/**
 * Settings the merge's conflicted result depends on, pinned so it never depends on the repository's own config.
 * Attributes would pick merge drivers and conversions, so they come from the empty tree.
 */
function pinnedMerge(root: string): string[] {
	const empty = git(root, ["mktree"], { trusted: true, input: "" });
	return [
		`--attr-source=${empty}`,
		"-c",
		"merge.default=text",
		"-c",
		"merge.conflictStyle=merge",
		"-c",
		"merge.renames=true",
		"-c",
		"merge.directoryRenames=conflict",
		"-c",
		"merge.renormalize=false",
	];
}

/** The tree `git merge-tree` writes for merging `base` into `head`, conflict markers included. */
export function conflicted(root: string, head: string, base: string): string {
	const merged = git(
		root,
		[...pinnedMerge(root), "merge-tree", "--write-tree", "--name-only", "--no-messages", head, base],
		{ trusted: true, allowFailure: true },
	);
	const tree = merged.stdout.split("\n")[0];
	if ((merged.status !== 0 && merged.status !== 1) || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(tree))
		throw new Error(`cannot merge ${base} into ${head}: ${merged.stderr.trim()}`);
	return tree;
}
