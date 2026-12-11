// `[land.generated]`: the watcher regenerates a repository's declared generated files with no agent. The base's
// command runs in the fixer's sandbox on the host's own merge; the host checks the tree it returns and writes the
// commit itself, so the watcher's own records, never the commit, show what made it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isGenerated, type LandGenerated, MANIFEST_FILE, parseQuestManifest } from "@kixel-ai/quest-core/core";
import type { Regeneration } from "@kixel-ai/quest-core/github/review-trust";
import { BOT, contains, git, mergeBase, tryGit } from "./land";
import { save } from "./land-daemon";
import { type FixResult, GENERATE_BRANCH, GENERATOR } from "./land-fix";
import { importFixer } from "./land-fixer-repository";
import { mergeResult } from "./land-fixer";

/** A generate pass: what the base declared, the host's merge it starts at, and the parents its commit takes. */
export interface Generation {
	generated: LandGenerated;
	/** The host's merge of the base into the PR head, or the head itself when it already holds the base. */
	merge: string;
	/** The PR head the queue dropped, then the base when `merge` merged it. */
	parents: string[];
}

/** `[land.generated]` as the base commit `commit` declares it, or null; throws on an invalid manifest. */
export function declaredGenerated(root: string, commit: string): LandGenerated | null {
	if (tryGit(root, ["cat-file", "-e", `${commit}:${MANIFEST_FILE}`]).status !== 0) return null;
	const parsed = parseQuestManifest(git(root, ["show", `${commit}:${MANIFEST_FILE}`]));
	if (!parsed.ok) throw new Error(`${MANIFEST_FILE} at ${commit} is invalid: ${parsed.problems.join("; ")}`);
	return parsed.manifest.land.generated;
}

/**
 * The generate pass for PR head `head` on `base`, or why there is none: the base declares no `[land.generated]`, or the
 * merge conflicts outside its paths. A conflict only in them takes the base's side, which the command then replaces.
 * The manifest is read from `base`, never from the head, so no PR chooses the command or the paths it may change.
 */
export function generation(root: string, head: string, base: string): Generation | { not: string } {
	const generated = declaredGenerated(root, base);
	if (generated === null) return { not: `${base} declares no [land.generated]` };
	if (contains(root, base, head)) return { generated, merge: head, parents: [head] };
	// A conflict Git names no file for, such as a directory rename split, may fall anywhere.
	const plain = tryGit(root, ["merge-tree", "--write-tree", "--name-only", "-z", head, base]);
	if (plain.status !== 0 && plain.status !== 1) throw new Error(`git merge-tree failed: ${plain.stderr.trim()}`);
	const { unlisted } = mergeResult(plain.stdout);
	if (unlisted !== undefined) return { not: `the merge conflicts at ${unlisted}, naming no conflicted file` };
	let not = "";
	const merged = mergeBase(root, head, base, (dir) => {
		const entries = git(dir, ["ls-files", "--unmerged", "-z"])
			.split("\0")
			.filter(Boolean)
			.map((line) => {
				const [mode, oid, stage] = line.slice(0, line.indexOf("\t")).split(" ");
				return { mode: mode!, oid: oid!, stage: stage!, path: line.slice(line.indexOf("\t") + 1) };
			});
		const outside = entries.find((entry) => !isGenerated(generated, entry.path) || entry.mode === "160000");
		if (entries.length === 0 || outside !== undefined) {
			not = outside
				? `the merge conflicts at ${outside.path}, which [land.generated] leaves to the fixer`
				: "the merge failed with no conflicted file";
			return false;
		}
		// The worktree starts at the base, so stage 2 is its side; a path the base deleted goes.
		const paths = [...new Set(entries.map((entry) => entry.path))];
		const info = paths.map((path) => {
			const ours = entries.find((entry) => entry.path === path && entry.stage === "2");
			return ours ? `${ours.mode} ${ours.oid} 0\t${path}` : `0 ${"0".repeat(entries[0]!.oid.length)} 0\t${path}`;
		});
		git(dir, ["update-index", "-z", "--index-info"], { input: `${info.join("\0")}\0` });
		return true;
	});
	if (!("head" in merged)) return { not: not || merged.detail };
	return { generated, merge: merged.head, parents: [head, base] };
}

/** A generate pass's result the host refuses, which spends the pass on its base. */
export class GenerateRefusal extends Error {}

/**
 * How a `[land.generated]` pass on a base left its PR to the fixer: the declared files were already current, the pass
 * failed (`output` is the tail of what its command printed, when it crashed), or host trouble interrupted it `times`
 * times, so it runs again.
 */
export type GenerateOutcome =
	| { kind: "unchanged" }
	| { kind: "failed"; failure: string; output?: string }
	| { kind: "interrupted"; failure: string; times: number };

/**
 * Check a generate pass's commit `head`, imported from the fixer's `checkout`, and write the commit the watcher
 * publishes in its place from `head`'s tree alone, which may differ from the host's merge only in declared paths, no
 * gitlink among them. A failed build's pass that changed nothing explains nothing, so it is `unchanged`. A result the
 * checks reject throws {@link GenerateRefusal}, as does any an agent wrote: the payload stamps its own identity on
 * those, never {@link GENERATOR}. Any other error is the host's own.
 */
export function generatedHead(
	root: string,
	state: string,
	number: number,
	pass: Generation,
	checkout: string,
	packs: string[] | undefined,
	result: FixResult,
	conflict: boolean,
): { kind: "regenerated"; result: FixResult } | { kind: "unchanged" } {
	if (result.action !== "fixed" || result.agent !== GENERATOR || result.model !== undefined)
		throw new GenerateRefusal(
			`the generate pass returned no ${GENERATOR} commit, so an older quest land fix ran an agent`,
		);
	try {
		importFixer(root, state, checkout, GENERATE_BRANCH, result.head, packs);
	} catch (error) {
		// It checks the repository the sandbox, running the PR's code, wrote.
		throw new GenerateRefusal(`the generate pass's repository is invalid: ${String(error)}`);
	}
	const changed = git(root, [
		"diff-tree",
		"-r",
		"-z",
		"--no-renames",
		"--ignore-submodules=none",
		pass.merge,
		result.head,
	]).split("\0");
	// Each change is its raw line, `:<mode> <mode> <oid> <oid> <status>`, then its path.
	for (let at = 0; at + 1 < changed.length; at += 2) {
		const [from, to] = changed[at]!.slice(1).split(" ");
		const path = changed[at + 1]!;
		if (!isGenerated(pass.generated, path))
			throw new GenerateRefusal(`the generate pass changed ${path}, which [land.generated] does not declare`);
		if (from === "160000" || to === "160000")
			throw new GenerateRefusal(`the generate pass changed the gitlink ${path}`);
	}
	const tree = git(root, ["rev-parse", `${result.head}^{tree}`]);
	if (!conflict && tree === git(root, ["rev-parse", `${pass.merge}^{tree}`])) return { kind: "unchanged" };
	const head = git(root, ["commit-tree", tree, ...pass.parents.flatMap((parent) => ["-p", parent])], {
		input: `quest land: regenerate ${pass.generated.paths.join(", ")}\n\nRan the base's [land.generated] command with no agent.\n`,
		env: BOT,
	});
	save(recordPath(state, number, head), pass.parents satisfies string[]);
	return {
		kind: "regenerated",
		result: {
			number,
			action: "fixed",
			head,
			reason: `regenerated ${pass.generated.paths.join(", ")} with the base's [land.generated] command`,
			agent: GENERATOR,
		},
	};
}

const recordPath = (state: string, number: number, head: string) => join(state, `generated-${number}-${head}.json`);

/**
 * The regeneration PR `number`'s `head` is when the watcher itself wrote it from a validated generate pass, else
 * undefined: its parents, the PR head it regenerated first, and each earlier head that one in turn regenerated. Only
 * the watcher's own records show that, never the commit, which anyone could copy.
 */
export function generatedBy(state: string, number: number, head: string): Regeneration | undefined {
	const read = (sha: string) => {
		const path = recordPath(state, number, sha);
		return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as string[]) : undefined;
	};
	const parents = read(head);
	if (parents === undefined) return undefined;
	const earlier: string[] = [];
	// Each record names a commit the watcher wrote from its first parent, so the chain ends: no commit is its own ancestor.
	for (let link = read(parents[0]!); link !== undefined; link = read(link[0]!)) earlier.push(link[0]!);
	return { kind: "generated", parents, earlier };
}
