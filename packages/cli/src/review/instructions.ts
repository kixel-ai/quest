// The base's agent instructions, review rules, and quest, which the head under review cannot change.

import { posix } from "node:path";
import { branchQuest } from "@kixel-ai/quest-core/doc";
import type { FileChange } from "@kixel-ai/quest-core/forge";
import { reviewGuard } from "@kixel-ai/quest-core/manifest-decisions";
import { commitReader } from "@kixel-ai/quest-core/manifest-parse";
import { changesCodeowners, INSTRUCTIONS, matches, protectedReason } from "@kixel-ai/quest-core/paths";
import { git } from "../sys/git";
import { exists, show } from "./history";
import type { Instructions } from "./types";

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/** The files that steer agents or reviewers. */
const RULES = [...INSTRUCTIONS, "**/CONTRIBUTING.md"];

/** Whether any of `paths` steers agents or reviewers. */
export const changesRules = (paths: readonly string[]): boolean =>
	paths.some((path) => RULES.some((pattern) => matches(pattern, path)));

/** Whether `paths` are all quests or Markdown, none of which steers agents. */
export const docsOnly = (paths: readonly string[]): boolean =>
	paths.length > 0 && paths.every((path) => path.startsWith("quest/") || /\.md$/i.test(path)) && !changesRules(paths);

/** The paths `mergeBase..head` changes: both sides of a rename, and every submodule update, whatever the local config hides. */
export const changedPaths = (root: string, mergeBase: string, head: string): string[] =>
	git(root, ["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", `${mergeBase}..${head}`])
		.split("\0")
		.filter(Boolean);

/** What `mergeBase..head` does to each file, as GitHub lists it: a rename once, by its new path and its `previous` one. */
export function changedFiles(
	root: string,
	mergeBase: string,
	head: string,
): { path: string; previous: string | null; change: FileChange }[] {
	const range = `${mergeBase}..${head}`;
	const fields = git(root, ["diff", "--name-status", "--find-renames", "--ignore-submodules=none", "-z", range])
		.split("\0")
		.filter(Boolean);
	const files: ReturnType<typeof changedFiles> = [];
	for (let i = 0; i + 1 < fields.length; ) {
		const status = fields[i]![0];
		if (status === "R") {
			files.push({ path: fields[i + 2]!, previous: fields[i + 1]!, change: "renamed" });
			i += 3;
		} else {
			const change = status === "A" ? "added" : status === "D" ? "removed" : "modified";
			files.push({ path: fields[i + 1]!, previous: null, change });
			i += 2;
		}
	}
	return files;
}

/**
 * What a round of `mergeBase..head` follows from the base commit `base`: the instructions for every path it changes
 * and the base's REVIEW.md, if any. `guarded` is why two reviewers read it at every size, or null: it changes a
 * protected path or the code owners, or the base's `quest.toml` guards every PR. `docsOnly` is whether one reviewer is otherwise enough at every size.
 */
export function baseRules(
	root: string,
	base: string,
	mergeBase: string,
	head: string,
): { files: Instructions[]; rules: string | null; guarded: string | null; docsOnly: boolean } {
	const changed = changedPaths(root, mergeBase, head);
	return {
		files: baseInstructions(root, base, changed),
		guarded:
			protectedReason(changed) !== null || changesCodeowners(changed)
				? "it changes protected paths or CODEOWNERS"
				: reviewGuard(commitReader((args) => git(root, args), base)),
		docsOnly: docsOnly(changed),
		rules: exists(root, base, "REVIEW.md") ? show(root, base, "REVIEW.md") : null,
	};
}

/**
 * The base's agent instructions for this change: `AGENTS.md` and `CLAUDE.md`
 * at the root and in every directory holding a changed path. A symlink is
 * followed once within the base, and a directory's two files are given once
 * when identical.
 */
export function baseInstructions(root: string, base: string, changed: string[]): Instructions[] {
	const dirs = new Set([""]);
	for (const path of changed) {
		const parts = path.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
	}
	const candidates = [...dirs].sort().flatMap((dir) => INSTRUCTION_FILES.map((name) => posix.join(dir, name)));
	const listed = git(root, ["ls-tree", "-z", base, "--", ...candidates]);
	const modes = new Map<string, string>();
	for (const entry of listed.split("\0").filter((e) => e !== "")) {
		const [meta, path] = entry.split("\t");
		modes.set(path, meta.split(" ")[0]);
	}
	const given: Instructions[] = [];
	for (const path of candidates) {
		const mode = modes.get(path);
		if (mode === undefined) continue;
		let source = path;
		if (mode === "120000") {
			source = posix.normalize(posix.join(posix.dirname(path), show(root, base, path)));
			if (source.startsWith("../") || !exists(root, base, source)) continue;
		}
		const content = show(root, base, source);
		const dir = posix.dirname(path);
		if (!given.some((other) => posix.dirname(other.path) === dir && other.text === content)) {
			given.push({ path, text: content });
		}
	}
	return given;
}

/** The quest file branch `branch` implements, as the base `sha` holds it, or null. */
export function questOf(root: string, sha: string, branch: string): { path: string; text: string } | null {
	if (!branch.startsWith("quest/")) return null;
	const path = branchQuest(branch);
	return exists(root, sha, path) ? { path, text: show(root, sha, path) } : null;
}
