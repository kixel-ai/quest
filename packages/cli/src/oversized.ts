// A review's size raised one rung when the change's diff outgrows the size it was labeled.

import type { Size } from "@kixel-ai/quest-core/core";
import { git } from "./git";
import { shifted } from "./models";

/**
 * The most changed lines a diff of each size keeps that size's review: past it, the review runs one rung up. Each is
 * the smallest line count past which that size's merged PRs were found to have caused a fix at least as often as the
 * next size's PRs overall, over 697 PRs merged in kixel-ai/quest from 2026-10-20 to 2026-12-08: S past 300 lines
 * 21% against M's 14%, M past 800 lines 33% against L's 30%. XS caused too few fixes to calibrate, so it shares S's
 * limit; L has no XL PRs to compare with.
 */
export const OVERSIZED: Readonly<Partial<Record<Size, number>>> = { XS: 300, S: 300, M: 800 };

/** Lockfiles, by file name, whose lines a tool writes rather than an author. */
export const LOCKFILES: readonly string[] = [
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"flake.lock",
	"go.sum",
	"Gemfile.lock",
	"mise.lock",
	"package-lock.json",
	"pnpm-lock.yaml",
	"poetry.lock",
	"uv.lock",
	"yarn.lock",
];

/** The lines a change's diff adds and removes outside lockfiles and generated files, and the paths it left out. */
export interface DiffLines {
	lines: number;
	excluded: string[];
}

/**
 * The changed lines of `mergeBase..head`, renames found so a moved file counts only its edits, and every attribute,
 * `linguist-generated` and binary detection included, read from the merge base so the change cannot exclude its own
 * lines.
 */
export function diffLines(root: string, change: { mergeBase: string; head: string }): DiffLines {
	const attrs = `--attr-source=${change.mergeBase}`;
	const fields = git(root, [
		attrs,
		"diff",
		"--numstat",
		"--find-renames",
		"-z",
		"--no-ext-diff",
		"--no-textconv",
		"--ignore-submodules=none",
		`${change.mergeBase}..${change.head}`,
	]).split("\0");
	const counted: { path: string; lines: number }[] = [];
	for (let i = 0; i < fields.length;) {
		const stat = fields[i]!;
		if (stat === "") {
			i++;
			continue;
		}
		const [added, removed, path] = stat.split("\t");
		// A rename's stat ends in an empty path, its two sides following as fields of their own.
		const renamed = path === "";
		counted.push({
			path: renamed ? fields[i + 2]! : path!,
			// Binary files show `-`, and have no lines.
			lines: (Number(added) || 0) + (Number(removed) || 0),
		});
		i += renamed ? 3 : 1;
	}
	const generated = new Set<string>();
	if (counted.length > 0) {
		const out = git(
			root,
			[attrs, "check-attr", "-z", "--stdin", "linguist-generated"],
			`${counted.map((each) => each.path).join("\0")}\0`,
		).split("\0");
		for (let i = 0; i + 2 < out.length; i += 3)
			if (out[i + 2] === "set" || out[i + 2] === "true") generated.add(out[i]!);
	}
	const excluded = counted.filter(
		(each) => generated.has(each.path) || LOCKFILES.includes(each.path.split("/").at(-1)!),
	);
	return {
		lines: counted.filter((each) => !excluded.includes(each)).reduce((sum, each) => sum + each.lines, 0),
		excluded: excluded.map((each) => each.path),
	};
}

/** `sized` one rung up, within XS..XL, when the change's {@link diffLines} pass its size's {@link OVERSIZED} limit. */
export function raiseOversized<T extends { size: Size; from: string }>(
	root: string,
	sized: T,
	change: { mergeBase: string; head: string },
): T {
	const limit = OVERSIZED[sized.size];
	if (limit === undefined) return sized;
	const { lines, excluded } = diffLines(root, change);
	if (lines <= limit) return sized;
	const size = shifted(sized.size, 1);
	const left = excluded.length === 0 ? "" : `, excluding ${excluded.join(", ")}`;
	return {
		...sized,
		size,
		from: `${sized.from} raised from ${sized.size} (${lines} changed lines over ${sized.size}'s ${limit}${left})`,
	};
}
