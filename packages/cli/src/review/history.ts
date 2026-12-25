// Reads of the reviewed commits, never of the checkout.

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { git } from "../sys/git";
import { ReviewInputError } from "./errors";
import type { Context } from "./harnesses/types";

/** The empty tree in `root`'s object format, whose attributes are none. */
export const emptyTree = (root: string) => git(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" });

/**
 * Refuse a Git older than 2.41, whose missing `--attr-source` would let a head's `.gitattributes` hide its hunks from
 * reviewers and agy, and its files from agy's export.
 */
export function requireAttrSource(): void {
	const printed = spawnSync("git", ["version"], { encoding: "utf8" }).stdout?.trim() ?? "";
	const [major, minor] = (/(\d+)\.(\d+)/.exec(printed) ?? []).slice(1).map(Number);
	// A Git that prints no version fails on the first command that needs it.
	if (major === undefined || minor === undefined || major > 2 || (major === 2 && minor >= 41)) return;
	throw new ReviewInputError(
		`quest needs Git 2.41 or later, whose --attr-source keeps the head's .gitattributes from hiding its hunks from reviewers and advisors; ${printed} is installed`,
	);
}

/** The text of `path` at commit `base`. */
export const show = (root: string, base: string, path: string) => git(root, ["show", `${base}:${path}`]);

/** Whether the checkout holds commit `sha`, which a head force-pushed away before this clone fetched it is not. */
export function present(root: string, sha: string): boolean {
	try {
		git(root, ["cat-file", "-e", `${sha}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

/** Whether `later` descends from `earlier`, or is it; false when either commit is missing. */
export function descends(root: string, earlier: string, later: string): boolean {
	return present(root, earlier) && covers(root, earlier, later);
}

/** Quote paths to compare even non-UTF-8 names losslessly, checking both modes and full object IDs. */
export function rawDiff(root: string, base: string, tip: string): string {
	return git(root, [
		"-c",
		"core.quotePath=true",
		"diff",
		"--raw",
		"--no-abbrev",
		"--no-renames",
		"--ignore-submodules=none",
		base,
		tip,
	]);
}

/** Whether a change from `earlier`'s merge base spans one from `later`'s: `later` descends from it, as when the base moved on. */
export function covers(root: string, earlier: string, later: string): boolean {
	try {
		git(root, ["merge-base", "--is-ancestor", earlier, later]);
		return true;
	} catch {
		return false;
	}
}

/** Whether commit `base` holds `path`. */
export function exists(root: string, base: string, path: string): boolean {
	return git(root, ["ls-tree", "--name-only", base, "--", path]) !== "";
}

/**
 * The flags of every diff a model reads, in place of the checkout's own: each file as text, since a head can plant a NUL
 * byte to trip Git's binary detection, which ignores attributes, with no helper or driver, and every submodule update.
 * Callers add `--attr-source=<empty tree>`, which keeps the head's attributes out.
 */
export const DIFF_FLAGS = ["--text", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none"];

/** `git diff` with `args` in the form a model reads, with no attributes but those of `empty`, the empty tree. */
export const modelDiff = (root: string, empty: string, args: string[]) =>
	git(root, [`--attr-source=${empty}`, "diff", ...DIFF_FLAGS, ...args]);

/** A CLI with no shell reads each diff beside its export of the head. Others read the patch directly. */
export function roundDiff(context: Context, empty: string, name: string, range: string): string {
	if (context.ranges) {
		context.ranges.push(range);
		return `the file named above that holds \`git diff ${range}\``;
	}
	const file = join(context.readable!, name);
	modelDiff(context.root, empty, ["--patch", `--output=${file}`, ...range.split(" ")]);
	return `\`${file}\``;
}
