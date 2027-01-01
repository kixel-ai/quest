import { type BigIntStats, lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { git } from "../sys/git";

/** A file of the working tree as Git would store it. */
export interface TreeFile {
	path: string;
	/** Git flakes omit untracked files even though a shell command can read them. */
	untracked?: true;
	/** Git's mode: `100644`, `100755`, `120000` for a symlink, or `160000` for a submodule. */
	mode: string;
	/** The blob or commit id Git gives its content, or {@link DIRTY} for a submodule with uncommitted changes. */
	oid: string;
}

/** Git's mode for a regular file: its owner's execute bit, or on Windows, the mode `recorded` Git already has. */
export function regularMode(mode: number, recorded: string | undefined): string {
	if (process.platform === "win32") return recorded?.startsWith("100") ? recorded : "100644";
	return mode & 0o100 ? "100755" : "100644";
}

export function fileKey({ path, mode, oid, untracked }: TreeFile): string[] {
	return untracked ? [path, mode, oid, "untracked"] : [path, mode, oid];
}

/** The id of a submodule whose working tree holds changes no commit does, which no digest can name. */
export const DIRTY = "dirty";

export interface Tree {
	files: TreeFile[];
	stamps: ReadonlyMap<string, string | null>;
}

/** The `lstat` stamp for `path`, or null when it is absent or inaccessible. */
export function stamp(top: string, path: string): string | null {
	let info: BigIntStats | undefined;
	try {
		info = lstatSync(join(top, path), { bigint: true, throwIfNoEntry: false });
	} catch (error) {
		// One Git can list but no one can stat, such as under an unsearchable directory, reads as no file, as Git skips it.
		if ((error as NodeJS.ErrnoException).code !== undefined) return null;
		throw error;
	}
	return info === undefined ? null : `${info.mode} ${info.size} ${info.ino} ${info.mtimeNs} ${info.ctimeNs}`;
}

/**
 * Every file of the working tree at `top` that Git tracks or would add, sorted by path, with the ids Git gives them.
 * Clean files keep the index id, while modified, untracked, or converted files are hashed from their working bytes.
 * Ignored and deleted files and untracked nested repositories are left out. Each listed path is stamped before Git
 * compares or hashes it, so an edit after its id was read changes its stamp.
 */
export function treeFiles(top: string, { tracked = false }: { tracked?: boolean } = {}): Tree {
	const list = (args: string[]) => git(top, args).split("\0").filter(Boolean);
	const files = new Map<string, TreeFile>();
	const dirty = new Set<string>();
	const untracked: string[] = [];
	const stamps = new Map<string, string | null>();
	// One index snapshot. With -t only untracked entries start with "? " and lack stage data.
	for (const line of list([
		"ls-files",
		"-t",
		"-z",
		"--stage",
		...(tracked ? [] : ["--others", "--exclude-standard"]),
	])) {
		if (line.startsWith("? ")) {
			const path = line.slice(2);
			stamps.set(path, stamp(top, path));
			untracked.push(path);
			dirty.add(path);
			continue;
		}
		const tab = line.indexOf("\t");
		const [mode, oid, stage] = line.slice(2, tab).split(" ");
		const path = line.slice(tab + 1);
		stamps.set(path, stamp(top, path));
		// A conflicted path holds its sides in stages 1 to 3; its working-tree file is what a task reads.
		if (stage === "0") files.set(path, { path, mode: mode!, oid: oid! });
		else dirty.add(path);
	}
	const indexed = new Map(files);
	for (const path of convertedCheckouts(
		top,
		[...files.values()].filter((file) => file.mode.startsWith("100")).map((file) => file.path),
	))
		dirty.add(path);
	// A submodule with edits inside it is listed too, rather than passing as its gitlink.
	for (const path of list(["diff-files", "--name-only", "--ignore-submodules=none", "-z"])) dirty.add(path);

	const regular: TreeFile[] = [];
	for (const path of dirty) {
		files.delete(path);
		const info = lstatSync(join(top, path), { throwIfNoEntry: false });
		if (info === undefined) continue;
		if (info.isSymbolicLink())
			files.set(path, {
				path,
				mode: "120000",
				oid: git(top, ["hash-object", "--stdin"], { input: readlinkSync(join(top, path), "utf8") }),
			});
		else if (info.isDirectory()) {
			// An untracked nested repository, such as an agent's worktree, is no part of the tree.
			if (indexed.get(path)?.mode === "160000") files.set(path, { path, mode: "160000", oid: DIRTY });
		} else {
			const file = { path, mode: regularMode(info.mode, indexed.get(path)?.mode), oid: "" };
			regular.push(file);
			files.set(path, file);
		}
	}
	if (regular.length > 0) {
		// Unfiltered, so a file whose bytes differ from its commit's, such as with CRLF endings, never matches it.
		const batch = regular.filter((file) => !file.path.includes("\n"));
		if (batch.length > 0) {
			const paths = batch.map((file) => file.path).join("\n");
			const oids = git(top, ["hash-object", "--no-filters", "--stdin-paths"], { input: paths }).split("\n");
			for (const [index, file] of batch.entries()) file.oid = oids[index]!;
		}
		for (const file of regular.filter((file) => file.path.includes("\n")))
			file.oid = git(top, ["hash-object", "--no-filters", "--", file.path]);
	}
	for (const path of untracked) {
		const file = files.get(path);
		if (file) file.untracked = true;
	}
	return { files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), stamps };
}

/**
 * The paths among `paths` whose bytes checkout may convert, by their attributes and this checkout's configuration:
 * through a `filter` driver, such as Git LFS, whose smudge a checkout may skip, a `working-tree-encoding`, or to
 * CRLF line endings by `core.autocrlf` and `core.eol`, as Git's `convert.c` decides. Such a file reads as clean
 * while its bytes differ from its blob's, and maybe from another checkout's of the same commit. Asking costs no file
 * reads, unlike `ls-files --eol`.
 */
function convertedCheckouts(top: string, paths: string[]): string[] {
	if (paths.length === 0) return [];
	const autocrlf = git(top, ["config", "--get", "core.autocrlf"]).toLowerCase();
	const eol = git(top, ["config", "--get", "core.eol"]).toLowerCase();
	// The ending a `text` file without an `eol` attribute gets.
	const autoTrue = ["true", "yes", "on", "1"].includes(autocrlf);
	const textCrlf =
		autoTrue || (autocrlf !== "input" && (eol === "crlf" || (eol !== "lf" && process.platform === "win32")));
	const out = git(top, ["check-attr", "-z", "--stdin", "text", "eol", "crlf", "filter", "working-tree-encoding"], {
		input: paths.join("\0"),
	}).split("\0");
	const attrs = new Map<string, Record<string, string>>();
	for (let index = 0; index + 2 < out.length; index += 3) {
		const [path, name, value] = [out[index]!, out[index + 1]!, out[index + 2]!];
		if (!attrs.has(path)) attrs.set(path, {});
		attrs.get(path)![name] = value;
	}
	return paths.filter((path) => {
		const { text, eol: attr, crlf, filter, "working-tree-encoding": encoding } = attrs.get(path) ?? {};
		const set = (value: string | undefined) => value !== undefined && value !== "unspecified" && value !== "unset";
		if (set(filter) || set(encoding)) return true;
		// The legacy `crlf` attribute stands in for an unspecified `text`.
		const kind = text === "set" || text === "auto" || text === "unset" ? text : crlf === "input" ? "input" : crlf;
		if (kind === "unset" || kind === "input") return false;
		if (attr === "crlf") return true;
		if (attr === "lf") return false;
		return kind === "set" || kind === "auto" ? textCrlf : autoTrue;
	});
}
