// Only replay Quest's own repairs on the host. They run no code from the repository.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
// Land's runner leaves out hooks and global and system configuration, so checking out the parent runs none of its code.
import type { Regeneration } from "@kixel-ai/quest-github/review-trust";
import { fixQuests } from "@kixel-ai/quest-local/quest/move";
import { interrupted } from "./land-daemon";
import { git } from "./land-git";

/** The regeneration the watcher can prove by replay. */
const REGENERATIONS = "`quest check --fix`";

/**
 * Whether commit `head` in `root` is `quest check --fix` replayed on its only parent: the parent when the replay gives
 * `head`'s tree byte for byte, else why not. It checks out the parent in a worktree of its own in `state`, removed after. A replay
 * that fails shows nothing, so it says why, leaving the head's own review to the gate.
 */
export function regeneratedFrom(root: string, state: string, head: string): Regeneration | { not: string } {
	try {
		return replay(root, state, head);
	} catch (error) {
		if (interrupted(error) || !(error instanceof Error)) throw error;
		return { not: `replaying ${REGENERATIONS} for ${head} failed: ${error.message}` };
	}
}

function replay(root: string, state: string, head: string): Regeneration | { not: string } {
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
	// In the daemon's own state, so its next start can clear one a crash left without touching another daemon's.
	const dir = mkdtempSync(join(state, "quest-regenerate-"));
	const tree = join(dir, "tree");
	try {
		git(root, ["worktree", "add", "--detach", "--quiet", tree, parent]);
		try {
			fixQuests(tree);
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
