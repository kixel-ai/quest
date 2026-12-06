// `quest mv` and `quest rm`: git moves or deletes the files and stages the
// change, and the core edits the links in the documents that remain.
// `quest check --fix` makes `rm`'s link edit for quests the history deleted.
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";

import {
	check,
	formatFinding,
	isMilestone,
	isQuest,
	move,
	normalize,
	permanent,
	promote,
	questBranch,
	relocate,
	remove,
} from "@kixel-ai/quest-core/core";
import { type ClaimDependencies, claims } from "./claims";
import { GitError, git } from "./git";
import { checkout, exists, sources, under } from "./tree";

/** What a command changed, and what it left for the caller to look at. */
export interface Report {
	/** `R from -> to`, `D path`, or `M path`, one per change. */
	changes: string[];
	/** Mentions left for a person to edit, as `path:line: message`. */
	warnings: string[];
	/** `quest check` on the result. */
	findings: string[];
}

/**
 * Move a quest, or an epic directory and everything under it, and rewrite
 * every root-absolute link to it. Refuses while a moved quest is claimed,
 * since its branch would no longer name it.
 */
export async function moveQuest(
	root: string,
	fromArg: string,
	toArg: string,
	deps: ClaimDependencies,
): Promise<Report> {
	workTree(root);
	const from = treePath(root, fromArg);
	const to = treePath(root, toArg);
	if (!exists(root, from)) throw new Error(`${fromArg} does not exist`);
	const directory = statSync(join(root, from)).isDirectory();
	if (from === "quest" || permanent(directory ? `${from}/README.md` : from)) {
		throw new Error(
			`${fromArg} is permanent; the root epic and milestones never move`,
		);
	}
	if (!directory && !isQuest(from))
		throw new Error(`${fromArg} is not a quest document`);
	if (!directory && !isQuest(to))
		throw new Error(`${toArg} must name a Markdown quest document`);
	if (exists(root, to)) throw new Error(`${toArg} already exists`);
	if (relocate(to, from, from) !== null)
		throw new Error(`cannot move ${fromArg} inside itself`);

	const docs = sources(root);
	const moving = docs.filter((doc) => relocate(doc.path, from, to) !== null);
	if (moving.length === 0)
		throw new Error(`${fromArg} holds no quest documents`);
	const held = await claims(
		root,
		"origin",
		moving.map((doc) => questBranch(doc.path)),
		deps,
	);
	if (held.length > 0) {
		const list = held
			.map((claim) =>
				claim.url ? `${claim.branch} (${claim.url})` : claim.branch,
			)
			.join(", ");
		throw new Error(
			`refusing to move claimed quests: ${list}; their branches would no longer name them, so move them once the work merges or the claim is released`,
		);
	}

	const edited = move(docs, from, to);
	mkdirSync(join(root, posix.dirname(to)), { recursive: true });
	git(root, ["mv", "--", from, to]);
	write(root, edited.texts);
	// The move can put a required quest inside the epic requiring it, which then holds it.
	const holding = remove(sources(root), () => false);
	write(root, holding);
	const warnings = edited.missed.map(
		(link) =>
			`${relocate(link.path, from, to) ?? link.path}:${link.line}: links ${link.target} in a form mv cannot rewrite; update it by hand`,
	);
	return {
		changes: [
			`R ${from} -> ${to}`,
			...modified(new Map([...edited.texts, ...holding])),
		],
		warnings: [...warnings, ...mentions(root, from)],
		findings: findings(root),
	};
}

/**
 * `path` as a pathspec that matches only itself: git reads `*`, `?`, and `[...]` in a
 * pathspec as a pattern even after `--`, so `[S] x.md` would also match `S x.md`.
 */
function literal(path: string): string {
	return `:(literal)${path}`;
}

/**
 * Delete a quest, or an epic with the quests under it, and drop every list
 * entry that links to what was deleted, as `remove` does. The root is
 * permanent; a milestone goes only once it holds no other quest and is not
 * claimed, so retiring one never deletes work with it.
 */
export async function removeQuest(
	root: string,
	arg: string,
	recursive: boolean,
	deps: ClaimDependencies,
): Promise<Report> {
	workTree(root);
	const target = treePath(root, arg);
	if (!exists(root, target)) throw new Error(`${arg} does not exist`);
	const directory = statSync(join(root, target)).isDirectory();
	const readme = directory ? `${target}/README.md` : target;
	if (target === "quest" || (permanent(readme) && !isMilestone(readme))) {
		throw new Error(`${arg} is permanent; the root epic is never removed`);
	}
	if (!directory && !isQuest(target))
		throw new Error(`${arg} is not a quest document`);

	// An epic is its directory, or its README while it still holds other quests.
	const epic = directory
		? target
		: posix.basename(target) === "README.md"
			? posix.dirname(target)
			: null;
	const docs = sources(root);
	// A quest document git does not track is a draft: rm keeps it on disk and names it,
	// since git cannot restore what it never held. The index, not the disk, says what goes,
	// so a tracked quest already deleted in the editor is staged too.
	const tracked = new Set(
		git(root, ["ls-files", "-z", "--", "quest"]).split("\0").filter(Boolean),
	);
	const under = (path: string) =>
		epic !== null && relocate(path, epic, epic) !== null;
	const inside = docs.filter((doc) => under(doc.path));
	const trackedInside = [...tracked]
		.filter((path) => isQuest(path) && under(path))
		.sort();
	const holding = new Set([...inside.map((doc) => doc.path), ...trackedInside]);
	// A milestone goes only once empty, so retiring one never deletes the work in it, even with -r.
	const milestone =
		isMilestone(readme) && (exists(root, readme) || tracked.has(readme))
			? posix.dirname(readme)
			: null;
	const others = [...holding].filter((path) => path !== readme).length;
	if (milestone !== null && others > 0)
		throw new Error(
			`${arg} is a milestone holding ${others} other quest documents; move or remove them before removing it`,
		);
	const whole = epic !== null && (directory || holding.size > 1);
	const doomed = whole ? inside : docs.filter((doc) => doc.path === target);
	const removed = whole ? trackedInside : tracked.has(target) ? [target] : [];
	if (doomed.length === 0 && removed.length === 0)
		throw new Error(`${arg} holds no quest documents`);
	const drafts = doomed.filter((doc) => !tracked.has(doc.path));
	if (removed.length === 0) {
		throw new Error(
			whole
				? `${arg} holds only untracked drafts; delete them by hand if they should go`
				: `${arg} is an untracked draft; delete it by hand if it should go`,
		);
	}
	if (whole && removed.length > 1 && !recursive) {
		throw new Error(
			`${arg} is an epic holding ${removed.length} quest documents; pass -r to remove them all`,
		);
	}
	if (milestone !== null) {
		const held = await claims(root, "origin", [questBranch(readme)], deps);
		if (held.length > 0) {
			const list = held
				.map((claim) =>
					claim.url ? `${claim.branch} (${claim.url})` : claim.branch,
				)
				.join(", ");
			throw new Error(
				`refusing to remove claimed milestone: ${list}; remove it once the claim is released`,
			);
		}
	}

	const gone = new Set(removed);
	const edited = remove(docs, (path) => gone.has(path));
	// Only the quest documents go: notes, designs, and other files beside them stay.
	git(root, ["rm", "-q", "--", ...removed.map(literal)]);
	write(root, edited);
	const kept =
		epic !== null
			? git(root, ["ls-files", "-z", "--", literal(epic)])
					.split("\0")
					.filter(Boolean)
					.map(
						(path) =>
							`${path} is not a quest document, so rm kept it; delete it with git rm if it should go too`,
					)
			: [];
	const keptDrafts = drafts.map(
		(doc) =>
			`${doc.path} is an untracked draft, so rm kept it; delete it by hand if it should go too`,
	);
	return {
		changes: [...removed.map((path) => `D ${path}`), ...modified(edited)],
		warnings: [
			...keptDrafts,
			...kept,
			...mentions(root, milestone ?? (whole ? epic! : target)),
		],
		findings: findings(root),
	};
}

/**
 * Drop every list entry that links to a quest deleted in the history of `HEAD`, and of
 * `MERGE_HEAD` during a merge, that the working tree lacks, as `quest rm` drops the links to a
 * quest it deletes, and every epic's `Required` entry naming a quest in its own directory, which
 * the epic already waits for. Merging the base brings in the quests it finished as deletions, which
 * leaves this branch's links to them dangling. A quest the history moved is a rename, not a deletion,
 * and a link to a path that never held a quest is a mistake; both stay for `quest check` to report,
 * as does a link in prose. Writes the edited documents without staging them, and refuses while a
 * quest file is unmerged, since its conflict markers are not yet a document. Returns `M path` for
 * each.
 */
export function fixLinks(root: string): string[] {
	workTree(root, "quest check --fix reads the deleted quests from git history");
	const unmerged = git(root, ["ls-files", "--unmerged", "-z", "--", "quest"])
		.split("\0")
		.filter((line) => line !== "")
		.map((line) => line.slice(line.indexOf("\t") + 1));
	if (unmerged.length > 0) {
		throw new Error(
			`resolve the merge conflicts in ${[...new Set(unmerged)].join(", ")} before quest check --fix`,
		);
	}
	const heads = ["HEAD", "MERGE_HEAD"].filter((ref) => verified(root, ref));
	const deleted = new Set(
		heads.length === 0
			? []
			: // `--relative` names paths from `root`, as the tree's links do, when the tree is nested in its repository.
				git(root, [
					"log",
					"--relative",
					"--diff-filter=D",
					"--find-renames",
					"--name-only",
					"--format=",
					"-z",
					...heads,
					"--",
					"quest",
				])
					.split("\0")
					.filter(isQuest),
	);
	const edited = remove(
		sources(root),
		(path) => deleted.has(path) && !exists(root, path),
	);
	for (const [path, text] of edited) writeFileSync(join(root, path), text);
	return modified(edited);
}

/**
 * Promote the section headings `promote` can, as `quest check --fix` does after `fixLinks`. Writes
 * the documents without staging them, and returns `M path` for each.
 */
export function fixHeadings(root: string): string[] {
	const edited = promote(sources(root));
	for (const [path, text] of edited) writeFileSync(join(root, path), text);
	return modified(edited);
}

/** Whether `ref` names a commit, which an unborn `HEAD` or a missing `MERGE_HEAD` does not. */
function verified(root: string, ref: string): boolean {
	try {
		git(root, ["rev-parse", "--quiet", "--verify", `${ref}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

/**
 * A quest path as the tree writes it (`/quest/m0/a.md`), as the shell
 * completes it (`quest/m0/a.md`), or as a filesystem path to it.
 */
function treePath(root: string, arg: string): string {
	const tree = normalize(arg.replace(/^\/(?=quest(\/|$))/, ""));
	const path =
		tree === "quest" || tree.startsWith("quest/")
			? tree
			: relative(resolve(root), resolve(arg)).split(sep).join("/");
	if (path !== "quest" && !path.startsWith("quest/"))
		throw new Error(`${arg} is not under ${under(root, "quest")}`);
	return path;
}

/** Fail outside a git work tree, saying `why` the command needs one. */
function workTree(
	root: string,
	why = "quest mv and rm stage their change with git",
) {
	try {
		git(root, ["rev-parse", "--is-inside-work-tree"]);
	} catch {
		throw new Error(`${root} is not in a git work tree; ${why}`);
	}
}

/** Write each edited document, staging all but untracked drafts, which mv and rm never add for the user. */
function write(root: string, texts: Map<string, string>) {
	if (texts.size === 0) return;
	for (const [path, text] of texts) writeFileSync(join(root, path), text);
	// Exact paths only: a pathspec also matches what an index directory of the same name holds.
	const tracked = git(root, [
		"ls-files",
		"-z",
		"--",
		...[...texts.keys()].map(literal),
	])
		.split("\0")
		.filter((path) => texts.has(path));
	if (tracked.length > 0) git(root, ["add", "--", ...tracked.map(literal)]);
}

function modified(texts: Map<string, string>): string[] {
	return [...texts.keys()].sort().map((path) => `M ${path}`);
}

/**
 * Every line in a tracked or unignored untracked file that still names
 * `path`, or a path under it, which no
 * edit could safely change. A longer sibling name, such as `drain.md` or
 * `drain-2` for `drain`, is not a mention; a trailing full stop is.
 */
function mentions(root: string, path: string): string[] {
	const pattern = `${path.replace(/[.[\]()*+?{}|^$\\]/g, "\\$&")}\\.*([^A-Za-z0-9_.-]|$)`;
	let out: string;
	try {
		out = git(root, [
			"grep",
			"--untracked",
			"--exclude-standard",
			"-n",
			"-I",
			"-E",
			"-e",
			pattern,
		]);
	} catch (error) {
		// git grep exits 1 when nothing matches.
		if (error instanceof GitError && error.status === 1) return [];
		throw error;
	}
	return out
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const [file, number] = line.split(":", 2);
			return `${file}:${number}: mentions ${path}; update it by hand`;
		});
}

function findings(root: string): string[] {
	// A move or removal changes no submodule, so a skip `quest check` would note is not news here.
	const tree = checkout(root, () => {});
	return check(tree.docs, tree.exists).map(formatFinding);
}
