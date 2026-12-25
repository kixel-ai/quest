// A sandbox receives a disposable checkout and the base's argv. Only the watcher can write the published tree.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contains } from "@kixel-ai/quest-cli/pr/land";
import { commandEnvironment, spawnPiped } from "@kixel-ai/quest-cli/sys/program";
import { isGenerated, type LandGenerated, MANIFEST_FILE, parseQuestManifest } from "@kixel-ai/quest-core";
import type { Regeneration } from "@kixel-ai/quest-github/review-trust";
import { BOT, mergeBase } from "./land";
import { save } from "./land-daemon";
import { git, tryGit } from "./land-git";
import { plainTail, streamTail } from "./land-output";

/** Reject conflicts that Git cannot attribute to a declared path. */
function unlistedConflict(output: string): string | undefined {
	const fields = output.split("\0");
	const tree = fields[0];
	if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error("invalid protected merge tree");
	// The conflicted files end at an empty field, which opens the messages.
	let at = fields.indexOf("", 1);
	if (at < 0) throw new Error("invalid protected merge output");
	const conflicts = fields.slice(1, at);
	const listed = new Set(conflicts);
	let unlisted: string | undefined;
	// Each message is its path count, those paths, its type, and its text.
	for (at++; at < fields.length && fields[at] !== ""; ) {
		const count = Number(fields[at]);
		if (!Number.isSafeInteger(count) || count < 0 || at + count + 2 >= fields.length)
			throw new Error("invalid protected merge message");
		const named = fields.slice(at + 1, at + 1 + count);
		if (fields[at + 1 + count].startsWith("CONFLICT") && !named.some((path) => listed.has(path)))
			unlisted ??= named[0] ?? "an unnamed path";
		at += count + 3;
	}
	return unlisted;
}

/** A generate pass: what the base declared, the host's merge it starts at, and the parents its commit takes. */
export interface Generation {
	generated: LandGenerated;
	/** The host's merge of the base into the PR head, or the head itself when it already holds the base. */
	merge: string;
	/** The PR head the queue dropped, then the base when `merge` merged it. */
	parents: string[];
	/** The emptied epic READMEs `merge` removed, as {@link mergeBase} reports them. */
	emptied: string[];
}

/** `[land.generated]` as the base commit `commit` declares it, or null; throws on an invalid manifest. */
function declaredGenerated(root: string, commit: string): LandGenerated | null {
	if (tryGit(root, ["cat-file", "-e", `${commit}:${MANIFEST_FILE}`]).status !== 0) return null;
	const parsed = parseQuestManifest(git(root, ["show", `${commit}:${MANIFEST_FILE}`]));
	if (!parsed.ok) throw new GenerateRefusal(`${MANIFEST_FILE} at ${commit} is invalid: ${parsed.problems.join("; ")}`);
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
	if (contains(root, base, head)) return { generated, merge: head, parents: [head], emptied: [] };
	// A conflict Git names no file for, such as a directory rename split, may fall anywhere.
	const plain = tryGit(root, ["merge-tree", "--write-tree", "--name-only", "-z", head, base]);
	if (plain.status !== 0 && plain.status !== 1) throw new Error(`git merge-tree failed: ${plain.stderr.trim()}`);
	const unlisted = unlistedConflict(plain.stdout);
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
				? `the merge conflicts at ${outside.path}, which [land.generated] does not cover`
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
	return { generated, merge: merged.head, parents: [head, base], emptied: merged.emptied };
}

/**
 * Check out `merge` in the new repository `checkout`, for a sandbox that takes only a bounded upload. It holds every
 * commit, so `git merge-base`, `git log` and a flake's `revCount` answer as in a full clone, but the files of only the
 * merge, its parents and their merge bases: reading an older commit's files fails rather than answering wrong.
 */
function checkOut(root: string, checkout: string, merge: string): void {
	git(root, ["init", "--quiet", checkout]);
	const [, ...parents] = git(root, ["rev-list", "--parents", "-n", "1", merge]).split(" ");
	const forks = parents.length > 1 ? tryGit(root, ["merge-base", "--octopus", "--all", ...parents]) : undefined;
	// Status 1 is unrelated parents, which have no merge base.
	if (forks && forks.status !== 0 && forks.status !== 1)
		throw new Error(`git merge-base failed: ${forks.stderr.trim()}`);
	const whole = [merge, ...parents, ...(forks?.stdout.split("\n").filter(Boolean) ?? [])];
	const pack = (input: string[], ...filter: string[]) =>
		git(root, ["pack-objects", "--quiet", "--revs", ...filter, join(checkout, ".git", "objects", "pack", "pack")], {
			input: `${input.join("\n")}\n`,
		});
	pack([merge], "--filter=tree:0");
	pack(whole.map((commit) => `${commit}^{tree}`));
	git(checkout, ["checkout", "--quiet", "--detach", merge]);
}

/** Run the base's generator via the host sandbox and publish only its declared paths, using a private index. */
export async function regenerate(
	root: string,
	state: string,
	number: number,
	pass: Generation,
	sandbox: string,
	conflict: boolean,
): Promise<string | undefined> {
	const dir = mkdtempSync(join(state, "generate-"));
	try {
		const checkout = join(dir, "checkout");
		checkOut(root, checkout, pass.merge);
		// Bun can emit node:child_process's close before spawn returns, so await Bun's retained exit instead.
		const child = spawnPiped([sandbox, ...pass.generated.command], {
			cwd: checkout,
			env: commandEnvironment(),
			stdin: "ignore",
			detached: false,
		});
		const [code, ...tails] = await Promise.all([child.exited, streamTail(child.stdout), streamTail(child.stderr)]);
		// Each stream keeps its own share: the sandbox's own refusal is on stderr, which the command cannot flood out.
		const output = tails.map(plainTail).filter(Boolean).join("\n");
		if (code !== 0) throw new GenerateRefusal(`[land.generated] exited ${child.signalCode ?? code}`, output);
		// Never use the sandbox's Git metadata, objects, index or config. Preserve the trusted merge outside declared paths.
		const index = (...args: string[]) =>
			git(root, ["--literal-pathspecs", `--work-tree=${checkout}`, ...args], {
				env: { GIT_INDEX_FILE: join(dir, "index") },
			});
		index("read-tree", pass.merge);
		const paths = pass.generated.paths.filter(
			(path) => existsSync(join(checkout, path)) || index("ls-files", "--", path) !== "",
		);
		if (paths.length) index("add", "--all", "--force", "--", ...paths);
		const tree = index("write-tree");
		// Only a conflict's two-parent merge is a change with no tree change of its own.
		if (!(conflict && pass.parents.length > 1) && tree === git(root, ["rev-parse", `${pass.merge}^{tree}`]))
			return undefined;
		const changed = git(root, [
			"diff-tree",
			"-r",
			"-z",
			"--no-renames",
			"--ignore-submodules=none",
			pass.merge,
			tree,
		]).split("\0");
		// Each change is its raw line, `:<mode> <mode> <oid> <oid> <status>`, then its path.
		for (let at = 0; at + 1 < changed.length; at += 2) {
			const [from, to] = changed[at]!.slice(1).split(" ");
			const path = changed[at + 1]!;

			if (!isGenerated(pass.generated, path) || from === "160000" || to === "160000")
				throw new GenerateRefusal(`unexpected generated change at ${path}`, output);
		}
		const head = git(root, ["commit-tree", tree, ...pass.parents.flatMap((parent) => ["-p", parent])], {
			input: `quest land: regenerate ${pass.generated.paths.join(", ")}\n`,
			env: BOT,
		});
		save(recordPath(state, number, head), pass.parents);
		return head;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
export class GenerateRefusal extends Error {
	constructor(
		message: string,
		/** The end of what the generator and its sandbox printed, as {@link plainTail} leaves it. */
		readonly output = "",
	) {
		super(message);
	}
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
