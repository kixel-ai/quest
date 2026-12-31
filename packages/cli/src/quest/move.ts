// `quest mv` and `quest rm`: git moves or deletes the files and stages the
// change, and the core edits the links in the documents that remain.
// `quest check --fix` makes `rm`'s link edit for quests the history deleted.
import { lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import { isMilestone, isQuest, permanent, questBranch } from "@kixel-ai/quest-core/doc";
import { type Move, move, promote, relocate, relocateAll, remove, type Source } from "@kixel-ai/quest-core/edit";
import { InputError, Refusal } from "@kixel-ai/quest-core/forge";
import { comparePaths, normalize } from "@kixel-ai/quest-core/path";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import { type ClaimDependencies, claims } from "../pr/claims";
import { GitError, git } from "../sys/git";
import { lastDeletion } from "./history";
import { assertInside, assertWritable, checkout, exists, sources, under } from "./tree";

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
 * Move quests, or epic directories and everything under them, and rewrite every
 * root-absolute link to them in one pass. As with `git mv`, `args` ends with the
 * destination: with more than one source it must be an existing directory each
 * moves into, and with one it receives the source when it is an existing
 * directory and is otherwise the source's new path. Plans and checks every move
 * and claim against one snapshot of the tree before changing anything, so a bad
 * entry or a claimed quest leaves the working tree and index untouched.
 */
export async function moveQuests(root: string, args: readonly string[], deps: ClaimDependencies): Promise<Report> {
	workTree(root);
	if (args.length < 2) throw new InputError("quest mv needs a source and a destination");
	const docs = sources(root);
	const moves = plan(root, args, docs);
	const moving = docs.filter((doc) => relocateAll(doc.path, moves) !== null);
	const held = await claims(
		root,
		"origin",
		moving.map((doc) => questBranch(doc.path)),
		deps,
	);
	if (held.length > 0) {
		const list = held.map((claim) => (claim.url ? `${claim.branch} (${claim.url})` : claim.branch)).join(", ");
		throw new Refusal(
			`refusing to move claimed quests: ${list}; their branches would no longer name them, so move them once the work merges or the claim is released`,
		);
	}

	const edited = move(docs, moves);
	// A move can put a required quest inside the epic requiring it, which then holds it.
	// The tree after the move is the snapshot relocated and edited, so it needs no second read.
	const after = docs.map((doc) => {
		const path = relocateAll(doc.path, moves) ?? doc.path;
		return { path, text: edited.texts.get(path) ?? doc.text };
	});
	after.sort((a, b) => comparePaths(a.path, b.path));
	const holding = remove(after, () => false);
	const texts = new Map([...edited.texts, ...holding]);
	assertWritable(
		root,
		docs.map((doc) => doc.path).filter((path) => texts.has(relocateAll(path, moves) ?? path)),
	);
	for (const { from, to } of moves) {
		mkdirSync(join(root, posix.dirname(to)), { recursive: true });
		git(root, ["mv", "--", from, to]);
	}
	write(root, texts);
	const warnings = edited.missed.map(
		(link) => `${link.path}:${link.line}: links ${link.target} in a form mv cannot rewrite; update it by hand`,
	);
	return {
		changes: [...moves.map(({ from, to }) => `R ${from} -> ${to}`), ...modified(texts)],
		warnings: [
			...warnings,
			...mentions(
				root,
				moves.map(({ from }) => from),
			),
		],
		findings: findings(root),
	};
}

/** Every move `args` names, checked against the tree `docs` holds, refusing the batch on any bad entry. */
function plan(root: string, args: readonly string[], docs: readonly Source[]): Move[] {
	const destArg = args[args.length - 1];
	const dest = treePath(root, destArg);
	const into = exists(root, dest) && statSync(join(root, dest)).isDirectory();
	if (args.length > 2 && !into)
		throw new InputError(`${destArg} must be an existing directory to move several paths into`);
	const tracked = git(root, ["ls-files", "-z", "--", "quest"]).split("\0").filter(Boolean);
	const moves: (Move & { fromArg: string; toArg: string })[] = args.slice(0, -1).map((fromArg) => {
		const from = treePath(root, fromArg);
		const to = into ? `${dest}/${posix.basename(from)}` : dest;
		const toArg = into ? to : destArg;
		if (!exists(root, from)) throw new InputError(`${fromArg} does not exist`);
		const directory = statSync(join(root, from)).isDirectory();
		if (from === "quest" || permanent(directory ? `${from}/README.md` : from)) {
			throw new Refusal(`${fromArg} is permanent; the root epic and milestones never move`);
		}
		if (!directory && !isQuest(from)) throw new InputError(`${fromArg} is not a quest document`);
		if (!directory && !isQuest(to)) throw new InputError(`${toArg} must name a Markdown quest document`);
		if (relocate(to, from, from) !== null) throw new InputError(`cannot move ${fromArg} inside itself`);
		if (exists(root, to)) throw new InputError(`${toArg} already exists`);
		for (let parent = posix.dirname(to); parent !== "."; parent = posix.dirname(parent)) {
			if (!exists(root, parent)) continue;
			if (!statSync(join(root, parent)).isDirectory()) {
				throw new InputError(`${toArg} cannot be created: ${parent} is a file`);
			}
			assertInside(root, parent);
		}
		// git mv refuses an untracked source only once earlier moves have run, so refuse it first.
		if (!tracked.some((path) => relocate(path, from, from) !== null)) {
			throw new InputError(`${fromArg} is not tracked by git; add it or move it by hand`);
		}
		if (!docs.some((doc) => relocate(doc.path, from, to) !== null))
			throw new InputError(`${fromArg} holds no quest documents`);
		return { from, to, fromArg, toArg };
	});
	// Each moved path must be apart from every other entry's, or the moves' order would decide the result.
	const nested = (a: string, b: string) => relocate(a, b, b) !== null || relocate(b, a, a) !== null;
	for (const [i, a] of moves.entries()) {
		for (const b of moves.slice(i + 1)) {
			if (nested(a.from, b.from)) throw new InputError(`${a.fromArg} and ${b.fromArg} overlap; move each path once`);
			if (nested(a.to, b.to))
				throw new InputError(
					`${a.fromArg} and ${b.fromArg} would both move to ${a.to === b.to ? a.toArg : `overlapping paths ${a.toArg} and ${b.toArg}`}`,
				);
		}
		for (const b of moves) {
			if (b !== a && relocate(a.to, b.from, b.from) !== null) {
				throw new InputError(`cannot move ${a.fromArg} into ${b.fromArg}, which moves too`);
			}
		}
	}
	return moves.map(({ from, to }) => ({ from, to }));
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
	if (!exists(root, target)) throw new InputError(`${arg} does not exist`);
	if (lstatSync(join(root, target)).isSymbolicLink())
		throw new InputError(`${arg} is a symbolic link, not a quest document; delete it by hand`);
	const directory = statSync(join(root, target)).isDirectory();
	const readme = directory ? `${target}/README.md` : target;
	if (target === "quest" || (permanent(readme) && !isMilestone(readme))) {
		throw new Refusal(`${arg} is permanent; the root epic is never removed`);
	}
	if (!directory && !isQuest(target)) throw new InputError(`${arg} is not a quest document`);

	// An epic is its directory, or its README while it still holds other quests.
	const epic = directory ? target : posix.basename(target) === "README.md" ? posix.dirname(target) : null;
	const docs = sources(root);
	// A quest document git does not track is a draft: rm keeps it on disk and names it,
	// since git cannot restore what it never held. The index, not the disk, says what goes,
	// so a tracked quest already deleted in the editor is staged too.
	const tracked = new Set(git(root, ["ls-files", "-z", "--", "quest"]).split("\0").filter(Boolean));
	const under = (path: string) => epic !== null && relocate(path, epic, epic) !== null;
	const inside = docs.filter((doc) => under(doc.path));
	const trackedInside = [...tracked].filter((path) => isQuest(path) && under(path)).sort();
	const holding = new Set([...inside.map((doc) => doc.path), ...trackedInside]);
	// A milestone goes only once empty, so retiring one never deletes the work in it, even with -r.
	const milestone = isMilestone(readme) && (exists(root, readme) || tracked.has(readme)) ? posix.dirname(readme) : null;
	const others = [...holding].filter((path) => path !== readme).length;
	if (milestone !== null && others > 0)
		throw new Refusal(
			`${arg} is a milestone holding ${others} other quest documents; move or remove them before removing it`,
		);
	const whole = epic !== null && (directory || holding.size > 1);
	const doomed = whole ? inside : docs.filter((doc) => doc.path === target);
	const removed = whole ? trackedInside : tracked.has(target) ? [target] : [];
	if (doomed.length === 0 && removed.length === 0) throw new InputError(`${arg} holds no quest documents`);
	const drafts = doomed.filter((doc) => !tracked.has(doc.path));
	if (removed.length === 0) {
		throw new InputError(
			whole
				? `${arg} holds only untracked drafts; delete them by hand if they should go`
				: `${arg} is an untracked draft; delete it by hand if it should go`,
		);
	}
	if (whole && removed.length > 1 && !recursive) {
		throw new InputError(`${arg} is an epic holding ${removed.length} quest documents; pass -r to remove them all`);
	}
	if (milestone !== null) {
		const held = await claims(root, "origin", [questBranch(readme)], deps);
		if (held.length > 0) {
			const list = held.map((claim) => (claim.url ? `${claim.branch} (${claim.url})` : claim.branch)).join(", ");
			throw new Refusal(`refusing to remove claimed milestone: ${list}; remove it once the claim is released`);
		}
	}

	const gone = new Set(removed);
	const edited = remove(docs, (path) => gone.has(path));
	assertWritable(root, edited.keys());
	// Only the quest documents go: notes, designs, and other files beside them stay.
	git(root, ["rm", "-q", "--", ...removed.map(literal)]);
	write(root, edited);
	const kept =
		epic !== null
			? git(root, ["ls-files", "-z", "--", literal(epic)])
					.split("\0")
					.filter(Boolean)
					.map((path) => `${path} is not a quest document, so rm kept it; delete it with git rm if it should go too`)
			: [];
	const keptDrafts = drafts.map(
		(doc) => `${doc.path} is an untracked draft, so rm kept it; delete it by hand if it should go too`,
	);
	return {
		changes: [...removed.map((path) => `D ${path}`), ...modified(edited)],
		warnings: [...keptDrafts, ...kept, ...mentions(root, [milestone ?? (whole ? epic! : target)])],
		findings: findings(root),
	};
}

/**
 * Drop every list entry that links to a quest deleted in the history of `HEAD`, and of
 * `MERGE_HEAD` during a merge, that the working tree lacks, as `quest rm` drops the links to a
 * quest it deletes, and every epic's `Required` entry naming a quest in its own directory, which
 * the epic already waits for. Merging the base brings in the quests it finished as deletions, which
 * leaves this branch's links to them dangling. A quest the history moved is a rename, not a deletion,
 * and a link to a path that never held a quest is a mistake; both stay for `quest check` to report.
 * Any other link to a deleted quest, such as one in prose, becomes its plain text. Promotes misleveled
 * headings and cleans up their links too. Writes the edited documents without staging them, and refuses while a
 * quest file is unmerged, since its conflict markers are not yet a document. Returns `M path` for
 * each.
 */
export function fixQuests(root: string): string[] {
	workTree(root, "quest check --fix reads the deleted quests from git history");
	const unmerged = git(root, ["ls-files", "--unmerged", "-z", "--", "quest"])
		.split("\0")
		.filter((line) => line !== "")
		.map((line) => line.slice(line.indexOf("\t") + 1));
	if (unmerged.length > 0) {
		throw new Error(`resolve the merge conflicts in ${[...new Set(unmerged)].join(", ")} before quest check --fix`);
	}
	const edited = fixEdits(root, sources(root), (path) => exists(root, path));
	assertWritable(root, edited.keys());
	for (const [path, text] of edited) writeFileSync(join(root, path), text);
	return modified(edited);
}

/** The edits of `quest check --fix` on the given working or staged tree, without writing files. */
export function fixEdits(root: string, docs: Source[], present: (path: string) => boolean): Map<string, string> {
	const heads = ["HEAD", "MERGE_HEAD"].filter((ref) => verified(root, ref));
	// The sources themselves are present. Ask Git only about missing quest
	// links, once per distinct path across both removal passes.
	const checked = new Map(docs.map(({ path }) => [path, false]));
	const gone = (path: string) => {
		if (!path.startsWith("quest/") || !isQuest(path) || path.includes("\0")) return false;
		if (!checked.has(path)) {
			const added = heads.map((head) => lastDeletion(root, head, path)).find((found) => found !== null);
			checked.set(path, !present(path) && added !== undefined && !added.has(posix.basename(path)));
		}
		return checked.get(path)!;
	};
	// Promote first so list links stay links while they are removed. Removing a
	// now-empty correctly-levelled section can expose another off-level heading,
	// so promote and remove once more for an idempotent result.
	const firstPromotion = promote(docs);
	const firstStaged = docs.map(({ path, text }) => ({ path, text: firstPromotion.get(path) ?? text }));
	const firstRemoval = remove(firstStaged, gone);
	const afterFirst = new Map(firstStaged.map(({ path, text }) => [path, firstRemoval.get(path) ?? text]));
	const promoted = promote([...afterFirst].map(([path, text]) => ({ path, text })));
	const afterPromotion = new Map(afterFirst);
	for (const [path, text] of promoted) afterPromotion.set(path, text);
	const second = remove(
		[...afterPromotion].map(([path, text]) => ({ path, text })),
		gone,
	);
	for (const [path, text] of second) afterPromotion.set(path, text);
	return new Map([...afterPromotion].filter(([path, text]) => text !== docs.find((doc) => doc.path === path)?.text));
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
		tree === "quest" || tree.startsWith("quest/") ? tree : relative(resolve(root), resolve(arg)).split(sep).join("/");
	if (path !== "quest" && !path.startsWith("quest/"))
		throw new InputError(`${arg} is not under ${under(root, "quest")}`);
	return path;
}

/** Fail outside a git work tree, saying `why` the command needs one. */
function workTree(root: string, why = "quest mv and rm stage their change with git") {
	try {
		git(root, ["rev-parse", "--is-inside-work-tree"]);
	} catch {
		throw new InputError(`${root} is not in a git work tree; ${why}`);
	}
}

/** Write each edited document, which the caller has checked is writable, staging all but untracked drafts, which mv and rm never add for the user. */
function write(root: string, texts: Map<string, string>) {
	if (texts.size === 0) return;
	for (const [path, text] of texts) writeFileSync(join(root, path), text);
	// Exact paths only: a pathspec also matches what an index directory of the same name holds.
	const tracked = git(root, ["ls-files", "-z", "--", ...[...texts.keys()].map(literal)])
		.split("\0")
		.filter((path) => texts.has(path));
	if (tracked.length > 0) git(root, ["add", "--", ...tracked.map(literal)]);
}

function modified(texts: Map<string, string>): string[] {
	return [...texts.keys()].sort().map((path) => `M ${path}`);
}

/**
 * Every line in a tracked or unignored untracked file that still names one of
 * `paths`, or a path under it, which no edit could safely change, found in one
 * `git grep`. A longer sibling name, such as `drain.md` or `drain-2` for
 * `drain`, is not a mention; a trailing full stop is.
 */
function mentions(root: string, paths: readonly string[]): string[] {
	const patterns = paths.map((path) => `${path.replace(/[.[\]()*+?{}|^$\\]/g, "\\$&")}\\.*([^A-Za-z0-9_.-]|$)`);
	let out: string;
	try {
		out = git(root, [
			"grep",
			"--untracked",
			"--exclude-standard",
			"-z",
			"-n",
			"-I",
			"-E",
			...patterns.flatMap((pattern) => ["-e", pattern]),
		]);
	} catch (error) {
		// git grep exits 1 when nothing matches.
		if (error instanceof GitError && error.status === 1) return [];
		throw error;
	}
	const regexes = patterns.map((pattern) => new RegExp(pattern));
	// With -z each match is `file\0line\0text`, so a file name may hold a colon.
	return out
		.split("\n")
		.filter((line) => line !== "")
		.flatMap((line) => {
			const [file, number, ...rest] = line.split("\0");
			const text = rest.join("\0");
			return paths
				.filter((_, i) => regexes[i].test(text))
				.map((path) => `${file}:${number}: mentions ${path}; update it by hand`);
		});
}

function findings(root: string): string[] {
	// A move or removal changes no submodule, so a skip `quest check` would note is not news here.
	const tree = checkout(root, () => {});
	return check(tree.docs, tree.exists).map(formatFinding);
}
