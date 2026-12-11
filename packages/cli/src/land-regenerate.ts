// The land fixer's commits are a model's edits, so a high head it makes needs a new review, unless the watcher can show
// the commit is deterministic output it reproduces itself. Only quest's own in-process regeneration is replayed, since
// it runs no code from the repository.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Land's runner leaves out hooks and global and system configuration, so checking out the parent runs none of its code.
import type { Regeneration } from "@kixel-ai/quest-core/github/review-trust";
import { git } from "./land";
import { fixHeadings, fixLinks } from "./move";

/** The regenerations the watcher replays, as the land fixer's handback names them. */
export const REGENERATIONS = "`quest check --fix`";

/**
 * Whether commit `head` in `root` is `quest check --fix` replayed on its only parent: the parent when the replay gives
 * `head`'s tree byte for byte, else why not. It checks out the parent in a worktree of its own, removed after. A replay
 * that fails shows nothing, so it says why, leaving the head's own review to the gate.
 */
export function regeneratedFrom(root: string, head: string): Regeneration | { not: string } {
	try {
		return replay(root, head);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return { not: `replaying ${REGENERATIONS} for ${head} failed: ${error.message}` };
	}
}

function replay(root: string, head: string): Regeneration | { not: string } {
	const [, ...parents] = git(root, ["rev-list", "--parents", "-n", "1", head]).split(" ");
	if (parents.length !== 1) return { not: `${head} has ${parents.length} parents, so it is no regeneration of one` };
	const parent = parents[0]!;
	// The replay reads and writes the quest tree on the watcher's host, so a link there could reach past the worktree.
	const linked = git(root, ["ls-tree", "-r", "-z", "--full-tree", parent, "--", "quest"])
		.split("\0")
		.find((line) => line.startsWith("120000 ") || line.startsWith("160000 "));
	if (linked !== undefined)
		return {
			not: `${parent} holds a link at ${linked.slice(linked.indexOf("\t") + 1)}, which the replay never follows`,
		};
	const dir = mkdtempSync(join(tmpdir(), "quest-regenerate-"));
	const tree = join(dir, "tree");
	try {
		git(root, ["worktree", "add", "--detach", "--quiet", tree, parent]);
		try {
			// In the order `quest check --fix` runs them.
			fixLinks(tree);
			fixHeadings(tree);
			fixLinks(tree);
			git(tree, ["add", "--all"]);
			return git(tree, ["write-tree"]) === git(root, ["rev-parse", `${head}^{tree}`])
				? { kind: "check-fix", parent }
				: { not: `${head} is not ${REGENERATIONS} replayed on ${parent}` };
		} finally {
			git(root, ["worktree", "remove", "--force", tree]);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
