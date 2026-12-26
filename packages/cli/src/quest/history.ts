import { basename } from "node:path";
import { git } from "../sys/git";

/**
 * Whether the last change to a missing quest was a deletion. Full history
 * keeps a side branch that added and finished the quest between two merges,
 * even when neither merge parent holds the path. Filter for deletions so
 * a later merge cannot pair the path with unrelated additions on either branch.
 */
export function lastDeletion(root: string, head: string, target: string): Set<string> | null {
	const commit = git(root, [
		"log",
		"-1",
		"--full-history",
		"--no-renames",
		"--diff-filter=D",
		"--format=%H",
		head,
		"--",
		`:(literal)${target}`,
	]);
	if (!commit) return null;
	// Only this commit needs rename detection. A diff scoped to the old
	// path alone would hide a move's destination.
	const fields = git(root, [
		"diff-tree",
		"-m",
		"-r",
		"-M",
		"-z",
		"--name-status",
		"--relative",
		"--root",
		"--no-commit-id",
		commit,
	]).split("\0");
	let removed = false;
	const added = new Set<string>();
	for (let index = 0; index + 1 < fields.length; index += /^[RC]/.test(fields[index]!) ? 3 : 2) {
		if (fields[index] === "D" && fields[index + 1] === target) removed = true;
		if (fields[index] === "A" && fields[index + 1].startsWith("quest/")) added.add(basename(fields[index + 1]));
	}
	return removed ? added : null;
}
