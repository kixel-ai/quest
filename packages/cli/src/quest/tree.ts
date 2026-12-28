// Loading the quest tree for the core to read: from a checkout on disk, or
// from a commit, such as the upstream default branch's tip.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type Doc, isQuest, parse, resolve } from "@kixel-ai/quest-core/doc";
import type { Source } from "@kixel-ai/quest-core/edit";
import type { Checkout, Kind } from "@kixel-ai/quest-core/init";
import { comparePaths } from "@kixel-ai/quest-core/path";
import { discoveryEnv, GitInterrupted } from "../sys/git";
import { Lru } from "../sys/lru";

/**
 * `<root>/<path>` as a user would name it in an error: `./quest`, not the
 * normalized `quest`.
 */
export function under(root: string, path: string): string {
	return `${root.replace(/\/+$/, "")}/${path}`;
}

/** Every quest document under `<root>/quest`, sorted, repository-relative. As in a commit, a symbolic link is none. */
export function collect(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		// Dirent types do not follow symlinks, so a directory symlink can never
		// make this recurse forever.
		for (const entry of readdirSync(under(root, dir), { withFileTypes: true })) {
			const path = `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				walk(path);
			} else if (entry.isFile() && isQuest(path)) {
				out.push(path);
			}
		}
	};
	try {
		walk("quest");
	} catch (error) {
		throw new Error(`scanning ${under(root, "quest")}: ${(error as Error).message}`);
	}
	return out.sort(comparePaths);
}

/** Fail unless the existing `path`, with its links followed, stays inside `root`. */
export function assertInside(root: string, path: string): void {
	const real = relative(realpathSync(root), realpathSync(join(root, path)));
	if (real === ".." || real.startsWith(`..${sep}`) || isAbsolute(real))
		throw new Error(`${path} resolves outside ${root}; refusing to write through it`);
}

/** Fail unless every one of `paths` is a regular file inside `root`, so a caller can check them all before writing any. */
export function assertWritable(root: string, paths: Iterable<string>): void {
	for (const path of paths) {
		if (!lstatSync(join(root, path)).isFile()) throw new Error(`${path} is not a regular file; refusing to write it`);
		assertInside(root, path);
	}
}

/** Every quest document's source text, in tree order. */
export function sources(root: string): Source[] {
	const paths = collect(root);
	if (paths.length === 0) throw new Error(`no quest documents found under ${under(root, "quest")}`);
	return paths.map((path) => ({ path, text: read(root, path) }));
}

/** Every quest document, parsed, in tree order. */
export function load(root: string): Doc[] {
	return sources(root).map((source) => parse(source.path, source.text));
}

/** Whether a repository-relative path exists under `root`, on disk alone. */
export function exists(root: string, path: string): boolean {
	return existsSync(join(root, path));
}

/** A quest tree as `quest check` reads it: its documents, and whether a repository-relative path exists. */
export interface Snapshot {
	docs: Doc[];
	exists(path: string): boolean;
}

/**
 * Called once per submodule whose links are skipped, rather than reported broken,
 * because no local git directory holds the commit its gitlink pins.
 */
export type Note = (message: string) => void;

/**
 * The quest tree in the checkout at `root`. A path inside a submodule that is
 * not checked out, as in a fresh worktree, resolves at the submodule's pinned
 * commit instead of its empty directory.
 */
export function checkout(root: string, note: Note): Snapshot & { sources: Source[] } {
	const read = sources(root);
	return { sources: read, docs: read.map(({ path, text }) => parse(path, text)), exists: onDisk(root, note) };
}

/**
 * The quest tree at `commit`, read from git rather than the checkout, with
 * paths relative to `root` as on disk. A symbolic link is a path, not a quest.
 * A path inside a submodule resolves at the commit its gitlink pins; with
 * `note` null, as in a bare repository with no submodule checkouts, every such
 * path exists instead.
 */
export function snapshot(root: string, commit: string, note: Note | null): Snapshot {
	const tree = committedSources(root, commit, note);
	return { docs: tree.sources.map(parseCommitted), exists: tree.exists };
}

/** Parse a committed blob once while {@link parsedDocs} keeps it. A blob can occur at several paths, so preserve the caller's path. */
export function parseCommitted(source: CommittedSource): Doc {
	if (source.oid !== undefined && source.mode !== "120000") {
		const cached = parsedDocs.get(source.oid);
		if (cached !== undefined)
			return cached.doc.path === source.path ? cached.doc : { ...cached.doc, path: source.path };
		const doc = parse(source.path, source.text);
		parsedDocs.set(source.oid, { doc, length: source.text.length });
		return doc;
	}
	return parse(source.path, source.text);
}

/** A quest document as committed: its source text and its file mode. */
export interface CommittedSource extends Source {
	mode: string;
	/** Git blob object, when this source is a regular blob. */
	oid?: string;
}

/**
 * Every quest document's source at `ref`, a commit or a tree, in tree order, read from git
 * objects alone, and whether a repository-relative path exists there. For symlinks, `paths`
 * includes paths with empty text so edits cannot change the link. `follow` reads its target, and
 * a path exists as in a checkout, through any links on it. A `ref` that later moves changes nothing already read.
 */
export function committedSources(
	root: string,
	ref: string,
	note: Note | null,
	links: "skip" | "follow" | "paths" = "skip",
): { sources: CommittedSource[]; exists(path: string): boolean } {
	const repo = { dir: root };
	// `<commit>:<path>` starts at the repository's top level, which `root` may sit below.
	const [rootPrefix, commit] = git(repo, ["rev-parse", "--show-prefix", `${ref}^{}`])
		.toString("utf8")
		.split("\n") as [string, string];
	const tree = committed(repo, commit, note, "", ["--", "quest"]);
	const quests = tree.entries.filter((entry) => questDocument(entry, links));
	if (quests.length === 0) throw new Error(`no quest documents found under ${under(root, "quest")} at ${ref}`);

	// Only Git resolves symbolic links, against this tree and never against the host.
	const linked = ({ mode }: Entry) => links === "follow" && mode === "120000";
	const objects = quests.map((entry) => (linked(entry) ? `${commit}:${rootPrefix}${entry.path}` : entry.oid));
	const blobs = readBlobs(repo, objects, (index) => `${quests[index]!.path} at ${ref}`);
	const sources = quests.map(({ path, mode, oid }, index) => {
		const text = decode(blobs[index]!, path);
		return { path, mode, oid, text: links === "paths" && mode === "120000" ? "" : text };
	});
	sources.sort((a, b) => comparePaths(a.path, b.path));
	const referenced = new Set<string>();
	for (const source of sources) {
		for (const link of parseCommitted(source).links) {
			if (link.target.includes("://") || link.target.startsWith("mailto:")) continue;
			const target = resolve(source.path, link.target);
			if (target !== null) referenced.add(target);
		}
	}
	tree.prime(referenced);
	if (links !== "follow") return { sources, exists: tree.exists };
	// Avoid enumerating the repository when no referenced path is a symlink. Ordinary files and
	// submodules are already answered by the scoped tree above.
	const probe = new Set<string>();
	for (const path of referenced) {
		if (path === "") continue;
		const parts = path.split("/");
		for (let length = 1; length <= parts.length; length++) probe.add(parts.slice(0, length).join("/"));
	}
	const symlinked =
		probe.size > 0 && listTree(repo, commit, ["--", ...probe], false).some((entry) => entry.mode === "120000");
	const files = symlinked ? committedCheckout(root, commit) : null;
	// Only a path inside a submodule is left to the gitlink's tree; a link to nothing is itself in this one.
	const exists = (path: string) =>
		(files !== null && files.stat(path) !== null) ||
		(files !== null && files.lstat(path) === null && tree.exists(path)) ||
		(files === null && tree.exists(path));
	return { sources, exists };
}

/**
 * The blobs `objects` name, in order, with links followed; `name` says which one failed. Each object must name its
 * content for good, by blob ID or as `<commit ID>:<path>`, since {@link blobCache} keeps what it held.
 */
function readBlobs(repo: Repo, objects: string[], name: (index: number) => string): Uint8Array[] {
	// Held here too, since reading the missing ones can evict the rest.
	const blobs = new Map<string, Uint8Array>();
	const missing: string[] = [];
	for (const object of new Set(objects)) {
		const bytes = blobCache.get(object);
		if (bytes === undefined) missing.push(object);
		else blobs.set(object, bytes);
	}
	if (missing.length > 0) {
		// One `cat-file --batch` reads all new objects: `<oid> blob <size>\n<content>\n` each.
		const batch = git(repo, ["cat-file", "--batch", "--follow-symlinks", "-z"], `${missing.join("\0")}\0`);
		let offset = 0;
		missing.forEach((object) => {
			const header = batch.indexOf(10, offset);
			const blob = /^([0-9a-f]+) blob (\d+)$/.exec(batch.toString("utf8", offset, header));
			if (!blob) throw new Error(`cannot resolve ${name(objects.indexOf(object))}`);
			const size = Number(blob[2]);
			// Copied, since a slice would keep the whole batch alive.
			const bytes = Uint8Array.from(batch.subarray(header + 1, header + 1 + size));
			blobs.set(object, bytes);
			blobCache.set(object, bytes);
			offset = header + size + 2;
		});
	}
	return objects.map((object) => blobs.get(object)!);
}

/**
 * How many bytes of blobs, and of parsed documents' source, a process keeps for its next read. moq-dev/moq and moq.pro,
 * the largest quest trees, hold 1.7 MB each, so this keeps about ten whole ones, or far more that share documents.
 */
export const TREE_CACHE_LIMIT = 16 * 1024 * 1024;
/** Blobs by what names them for good, which is the same content in every repository and worktree. */
export const blobCache = new Lru<string, Uint8Array>(TREE_CACHE_LIMIT, (bytes) => bytes.byteLength);
/** Parsed documents by blob ID. */
const parsedDocs = new Lru<string, { doc: Doc; length: number }>(TREE_CACHE_LIMIT, ({ length }) => length);

/**
 * The files at `commit`, relative to `root`, as `quest init`'s plan reads them, so stub checks can judge a commit.
 * Links resolve within the tree alone: one that leaves it, or loops, resolves to nothing.
 */
export function committedCheckout(root: string, commit: string): Checkout {
	const repo = { dir: root };
	const entries = new Map<string, Entry>();
	const dirs = new Map<string, Set<string>>([["", new Set()]]);
	for (const entry of listTree(repo, commit, [])) {
		entries.set(entry.path, entry);
		for (let path = entry.path; path !== ""; ) {
			const slash = path.lastIndexOf("/");
			const dir = path.slice(0, Math.max(slash, 0));
			const names = dirs.get(dir) ?? new Set();
			dirs.set(dir, names.add(path.slice(slash + 1)));
			path = dir;
		}
	}
	const kind = (path: string): Kind | null => {
		if (dirs.has(path)) return "dir";
		const entry = entries.get(path);
		if (entry === undefined) return null;
		// Git checks out a submodule as a directory.
		return entry.type === "commit" ? "dir" : entry.mode === "120000" ? "symlink" : "file";
	};
	const blobs = new Map<string, Uint8Array>();
	const blob = (path: string): string => {
		const { oid } = entries.get(path)!;
		if (!blobs.has(oid)) {
			// Stubs and links are nearly all the plan reads, so the first read takes them together.
			const wanted = new Set([oid]);
			if (blobs.size === 0)
				for (const entry of entries.values())
					if (entry.mode === "120000" || entry.path.endsWith("/SKILL.md")) wanted.add(entry.oid);
			const oids = [...wanted];
			readBlobs(repo, oids, (index) => `${oids[index]} at ${commit}`).forEach((bytes, index) => {
				blobs.set(oids[index]!, bytes);
			});
		}
		// Lenient, as the plan reads a checkout.
		return Buffer.from(blobs.get(oid)!).toString("utf8");
	};
	/** `path` with its links followed, less the last one unless `last`, or null when that leaves the tree or loops. */
	const follow = (path: string, last: boolean): string | null => {
		const rest = path.split("/");
		let at = "";
		for (let hops = 0; rest.length > 0; ) {
			const name = rest.shift()!;
			if (name === "" || name === ".") continue;
			if (name === "..") {
				if (at === "") return null;
				at = at.slice(0, Math.max(at.lastIndexOf("/"), 0));
				continue;
			}
			const next = at === "" ? name : `${at}/${name}`;
			if (kind(next) === "symlink" && (last || rest.length > 0)) {
				const target = blob(next);
				// Linux gives up after 40 links too.
				if (target.startsWith("/") || ++hops > 40) return null;
				rest.unshift(...target.split("/"));
			} else if (kind(next) === null) return null;
			else at = next;
		}
		return at;
	};
	const lstat = (path: string) => {
		const at = follow(path, false);
		return at === null ? null : kind(at);
	};
	return {
		lstat,
		stat: (path) => {
			const at = follow(path, true);
			return at === null ? null : (kind(at) as Exclude<Kind, "symlink"> | null);
		},
		read: (path) => blob(follow(path, true)!),
		list: (path) => [...(dirs.get(follow(path, true)!) ?? [])],
		real: (path) => follow(path, true) ?? path,
	};
}

/** Whether `commit`, a commit or a tree, holds any quest document `committedSources` would read. */
export function hasQuests(root: string, commit: string): boolean {
	return listTree({ dir: root }, commit, ["--", "quest"]).some((entry) => questDocument(entry, "skip"));
}

/** A tree entry `committedSources` reads: a quest under `quest/`, optionally including symlinks. */
function questDocument({ mode, type, path }: Entry, links: "skip" | "follow" | "paths"): boolean {
	if (type !== "blob" || !path.startsWith("quest/") || !isQuest(path)) return false;
	return mode !== "120000" || links !== "skip";
}

/** The blobs and gitlinks under `commit`, recursively, limited to `paths` when it names any. */
function listTree(repo: Repo, commit: string, paths: string[], recursive = true): Entry[] {
	// `<mode> <type> <oid>\t<path>`; run in a work tree, git lists only its subtree, relative to it.
	const full = "gitdir" in repo ? ["--full-tree"] : [];
	const entries: Entry[] = [];
	for (const entry of git(repo, ["ls-tree", ...full, ...(recursive ? ["-r"] : []), "-z", commit, ...paths])
		.toString("utf8")
		.split("\0")) {
		if (entry === "") continue;
		const tab = entry.indexOf("\t");
		const [mode, type, oid] = entry.slice(0, tab).split(" ");
		entries.push({ mode, type, oid, path: entry.slice(tab + 1) });
	}
	return entries;
}

/** A repository to read: a work tree, or a submodule's git directory without one. */
type Repo = { dir: string } | { gitdir: string };

interface Entry {
	mode: string;
	type: string;
	oid: string;
	path: string;
}

interface Tree {
	entries: Entry[];
	prime(paths: Iterable<string>): void;
	exists(path: string): boolean;
}

/**
 * Whether a path exists in the checkout at `root`: on disk, or, inside a
 * submodule that is not checked out, at the commit its gitlink pins. A
 * checked-out submodule is a checkout of its own, so its submodules resolve the
 * same way. `prefix` is where `root` sits in the outermost checkout.
 */
function onDisk(root: string, note: Note, prefix = ""): (path: string) => boolean {
	const repo = { dir: root };
	let names: Map<string, string> | undefined;
	// Git runs in `root`, so it names the file relative to that.
	const modules = () =>
		(names ??= exists(root, ".gitmodules") ? gitmodules(repo, ["-f", ".gitmodules"]) : new Map<string, string>());
	const resolve = pins(repo, modules, note, prefix);
	const inner = new Map<string, (path: string) => boolean>();
	return (path) => {
		if (exists(root, path)) return true;
		for (const module of modules().keys()) {
			if (path === module) return gitlink(root, module) !== null;
			if (!path.startsWith(`${module}/`)) continue;
			const rest = path.slice(module.length + 1);
			if (existsSync(join(root, module, ".git"))) {
				let within = inner.get(module);
				if (!within) {
					within = onDisk(join(root, module), note, `${prefix}${module}/`);
					inner.set(module, within);
				}
				return within(rest);
			}
			const oid = gitlink(root, module);
			return oid !== null && resolve(module, oid, rest);
		}
		return false;
	};
}

/** The commit the index pins the submodule at `module` to, or null when that path is no gitlink. */
function gitlink(root: string, module: string): string | null {
	// `<mode> <oid> <stage>\t<path>`, listing the files under `module` instead when it is a directory.
	for (const entry of git({ dir: root }, ["ls-files", "-s", "-z", "--", `:(literal)${module}`])
		.toString("utf8")
		.split("\0")) {
		const tab = entry.indexOf("\t");
		const [mode, oid] = entry.slice(0, tab).split(" ");
		if (mode === "160000" && entry.slice(tab + 1) === module) return oid;
	}
	return null;
}

/** Committed paths, descending into a gitlink only when a link needs its contents. */
function committed(repo: Repo, commit: string, note: Note | null, prefix: string, scope: string[] = []): Tree {
	const entries = listTree(repo, commit, scope);
	const paths = new Set<string>();
	const modules = new Map<string, string>();
	for (const { type, oid, path } of entries) {
		paths.add(path);
		for (let dir = path; dir.includes("/"); ) {
			dir = dir.slice(0, dir.lastIndexOf("/"));
			paths.add(dir);
		}
		if (type === "commit") modules.set(path, oid);
	}
	let names: Map<string, string> | undefined;
	const resolve =
		note && pins(repo, () => (names ??= gitmodules(repo, ["--blob", `${commit}:.gitmodules`])), note, prefix);
	const checked = new Map<string, boolean>();
	const prime = (wanted: Iterable<string>) => {
		const ordinary = [...wanted].filter(
			(path) => !paths.has(path) && !checked.has(path) && !path.includes("\0") && !path.includes("\n"),
		);
		for (const path of wanted) if (path.includes("\0") || path.includes("\n")) checked.set(path, false);
		if (ordinary.length === 0) return;
		const result = git(
			repo,
			["cat-file", "--batch-check"],
			`${ordinary.map((path) => `${commit}:${rootPrefix}${path}`).join("\n")}\n`,
		)
			.toString("utf8")
			.split("\n")
			.filter(Boolean);
		ordinary.forEach((path, index) => {
			checked.set(path, result[index] !== undefined && !result[index]!.endsWith(" missing"));
		});
		const missing = ordinary.filter((path) => checked.get(path) === false);
		if (missing.length === 0) return;
		const prefixes = new Set<string>();
		for (const path of missing) {
			const parts = path.split("/");
			for (let length = 1; length <= parts.length; length++) prefixes.add(parts.slice(0, length).join("/"));
		}
		if (prefixes.size === 0) return;
		const gitlinks = new Map<string, string>();
		for (const raw of git(repo, ["ls-tree", "-z", commit, "--", ...prefixes])
			.toString("utf8")
			.split("\0")) {
			if (raw === "") continue;
			const tab = raw.indexOf("\t");
			const [mode, type, oid] = raw.slice(0, tab).split(" ");
			if (mode === "160000" && type === "commit" && oid !== undefined) {
				const path = raw.slice(tab + 1);
				gitlinks.set(path, oid);
				modules.set(path, oid);
			}
		}
		for (const path of missing) {
			let module: { path: string; oid: string } | null = null;
			const parts = path.split("/");
			for (let length = parts.length; length > 0; length--) {
				const candidate = parts.slice(0, length).join("/");
				const oid = gitlinks.get(candidate);
				if (oid !== undefined) {
					module = { path: candidate, oid };
					break;
				}
			}
			if (module !== null) {
				const rest = path.slice(module.path.length + 1);
				checked.set(path, rest === "" || !resolve || resolve(module.path, module.oid, rest));
			}
		}
	};
	const rootPrefix = "dir" in repo ? git(repo, ["rev-parse", "--show-prefix"]).toString("utf8").trimEnd() : "";
	return {
		entries,
		prime,
		exists(path) {
			if (paths.has(path)) return true;
			if (modules.has(path)) return true;
			const known = checked.get(path);
			if (known !== undefined) return known;
			for (const [module, oid] of modules) {
				if (path.startsWith(`${module}/`)) return !resolve || resolve(module, oid, path.slice(module.length + 1));
			}
			if (path.includes("\0") || path.includes("\n")) return false;
			try {
				git(repo, ["cat-file", "-e", `${commit}:${rootPrefix}${path}`]);
				checked.set(path, true);
				return true;
			} catch (error) {
				if (error instanceof GitInterrupted) throw error;
				checked.set(path, false);
				return false;
			}
		},
	};
}

/**
 * Whether a path inside the submodule at `module` exists at `oid`, the commit
 * its gitlink pins, reading each submodule's tree once. A submodule whose
 * commit no local git directory holds is noted and its paths all exist, since
 * a missing checkout says nothing about whether a link is broken.
 */
function pins(
	repo: Repo,
	names: () => Map<string, string>,
	note: Note,
	prefix: string,
): (module: string, oid: string, path: string) => boolean {
	const loaded = new Map<string, Tree | null>();
	return (module, oid, path) => {
		let tree = loaded.get(module);
		if (tree === undefined) {
			tree = pinned(repo, module, names().get(module) ?? module, oid, note, `${prefix}${module}/`);
			if (tree === null) {
				note(
					`skipped links into submodule ${prefix}${module}: no local git directory holds its pinned commit ${oid}; run git submodule update --init --recursive to check them`,
				);
			}
			loaded.set(module, tree);
		}
		return tree === null || tree.exists(path);
	};
}

/**
 * The tree of the submodule `name` at `module` at commit `oid`, read from the
 * first local git directory that holds that commit: the submodule's own
 * checkout, where `git submodule` keeps it for this work tree, then where it
 * keeps it for the main work tree, which a fresh linked worktree has not
 * initialized but shares objects with. Null when none holds it.
 */
function pinned(repo: Repo, module: string, name: string, oid: string, note: Note, prefix: string): Tree | null {
	const candidates: Repo[] = [];
	// Without its own gitdir, `git -C` would silently read the parent repository.
	if ("dir" in repo && existsSync(join(repo.dir, module, ".git"))) candidates.push({ dir: join(repo.dir, module) });
	// Git refuses a name that would climb out of its modules directory, so never follow one.
	if (!name.split(/[/\\]/).includes("..")) {
		candidates.push(...modulesDirs(repo, name));
	}
	for (const candidate of candidates) {
		try {
			return committed(candidate, oid, note, prefix);
		} catch {
			// That git directory lacks the commit; try the next.
		}
	}
	return null;
}

/** Where `git submodule` keeps the submodule `name`'s git directory for this work tree, then for the main one. */
function modulesDirs(repo: Repo, name: string): Repo[] {
	const dirs: Repo[] = [];
	try {
		const [own, common] = git(repo, [
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			`modules/${name}`,
			"--git-common-dir",
		])
			.toString("utf8")
			.trim()
			.split("\n");
		for (const gitdir of new Set([own, join(common, "modules", name)])) {
			if (existsSync(gitdir)) dirs.push({ gitdir });
		}
	} catch {
		// Not a repository git can locate a submodule directory for; only a checkout can hold it.
	}
	return dirs;
}

/** Each submodule's name by its path, from the `.gitmodules` file `git config` reads with `source`. */
function gitmodules(repo: Repo, source: string[]): Map<string, string> {
	let out: string;
	try {
		out = git(repo, ["config", "-z", ...source, "--get-regexp", "^submodule\\..*\\.path$"]).toString("utf8");
	} catch (error) {
		if (error instanceof GitInterrupted) throw error;
		// No `.gitmodules`, or no submodule in it: every name is its path.
		return new Map();
	}
	const names = new Map<string, string>();
	// `submodule.<name>.path\n<path>\0` each.
	for (const entry of out.split("\0")) {
		const newline = entry.indexOf("\n");
		if (newline < 0) continue;
		names.set(entry.slice(newline + 1), entry.slice("submodule.".length, newline - ".path".length));
	}
	return names;
}

function git(repo: Repo, args: string[], input = ""): Buffer {
	const where = "dir" in repo ? ["-C", repo.dir] : [`--git-dir=${repo.gitdir}`];
	try {
		return execFileSync("git", [...where, ...args], {
			env: discoveryEnv(),
			input,
			maxBuffer: 1 << 30,
			stdio: "pipe",
		});
	} catch (error) {
		const { signal, stderr: said } = error as { signal?: NodeJS.Signals | null; stderr?: unknown };
		if (signal) throw new GitInterrupted(args[0]!, signal);
		const stderr = String(said ?? "").trim();
		throw new Error(`git ${args[0]} failed${stderr ? `: ${stderr}` : ""}`);
	}
}

// Fatal, so a file that is not UTF-8 is an error rather than silently mangled
// text; ignoreBOM keeps a byte-order mark in the text, as the parser expects.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function read(root: string, path: string): string {
	try {
		return UTF8.decode(readFileSync(join(root, path)));
	} catch (error) {
		throw new Error(`reading ${path}: ${(error as Error).message}`);
	}
}

function decode(bytes: Uint8Array, path: string): string {
	try {
		return UTF8.decode(bytes);
	} catch (error) {
		throw new Error(`reading ${path}: ${(error as Error).message}`);
	}
}
