// `quest test`'s task result cache: a digest of everything a task reads, and the passes recorded under it on this host,
// so a task whose inputs a pass already covered is not run again.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	type BigIntStats,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	type Stats,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
	type ManifestTask,
	WORKSPACE_LOCKS,
	WORKSPACE_SHARED,
	type WorkspaceKind,
	workspaceRoot,
} from "@kixel-ai/quest-core/manifest";
import { matches } from "@kixel-ai/quest-core/paths";
import { parseToml } from "@kixel-ai/quest-core/toml";
import { parseTaskResult, type TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { type DiskCache, sqliteCache } from "../sys/disk-cache";
import { GitError, git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
import { pathExecutable } from "../sys/program";
import { acquire, privateDirectory, unlock, waiting } from "../sys/state-io";

// Cargo resolves these paths even when they are bare names, unlike executables, which Cargo finds on PATH.
const CARGO_PATH_KEYS = new Set([
	"build-dir",
	"cainfo",
	"dep-info-basedir",
	"directory",
	"local-registry",
	"lockfile-path",
	"path",
	"paths",
	"proxy-cainfo",
	"root",
	"rustc-link-search",
	"target-dir",
]);

// Linker switches that take no operand, so they cannot name a file; anything else, such as `--version-script=x` or
// `-Map=x`, may name one relative to the directory the linker runs in.
const OPERAND_FREE_LINKER_SWITCHES = new Set([
	"as-needed",
	"build-id",
	"export-dynamic",
	"gc-sections",
	"no-as-needed",
	"no-gc-sections",
	"no-undefined",
	"strip-all",
	"strip-debug",
]);

/** Whether `-C` option `option` is a link argument that names a library or switch but no file. */
function portableCodegenOption(option: string): boolean {
	const linkArg = /^link-arg=(.*)$/.exec(option)?.[1];
	if (linkArg === undefined) return false;
	// `-l:name` names a file, so only a bare library name passes.
	if (/^-l[\w+.-]+$/.test(linkArg)) return true;
	const linker = /^-Wl,--([\w-]+)$/.exec(linkArg)?.[1];
	return linker !== undefined && OPERAND_FREE_LINKER_SWITCHES.has(linker);
}

function portableCompilerFlags(value: unknown): boolean {
	const args = typeof value === "string" ? value.trim().split(/\s+/).filter(Boolean) : value;
	if (!Array.isArray(args)) return false;
	// Only an explicit allowlist of flags has operands we know cannot name files. Other flags can pass bare paths to
	// rustc, rustdoc, or the linker, even when neither the flag nor its operand contains a path separator.
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (typeof arg !== "string") return false;
		const codegen = /^-C(.*)$/.exec(arg)?.[1];
		if (codegen !== undefined) {
			const option = codegen === "" ? args[++index] : codegen;
			if (typeof option !== "string" || !portableCodegenOption(option)) return false;
			continue;
		}
		const flag = /^(?:-[ADFW]|--(?:allow|deny|forbid|warn|cfg|check-cfg|cap-lints)(?=$|=))(.*)$/.exec(arg);
		if (flag === null) return false;
		if (flag[1] === "") {
			const operand = args[++index];
			if (typeof operand !== "string" || /^[-@]/.test(operand)) return false;
		}
	}
	return true;
}

function absoluteCargoPath(value: string): boolean {
	// A rooted path with no drive on Windows still depends on the current drive.
	return isAbsolute(value) && (process.platform !== "win32" || /^(?:[a-z]:|[\\/]{2})/i.test(value));
}

function cargoConfigUsesRelativePaths(value: unknown, key = ""): boolean {
	if (key === "rustflags" || key === "rustdocflags") return !portableCompilerFlags(value);
	if ((key === "rustc-flags" || key === "rustc-cdylib-link-arg") && (typeof value === "string" || Array.isArray(value)))
		return value.length > 0;
	if (typeof value === "string") {
		if (CARGO_PATH_KEYS.has(key) || (key === "target" && value.endsWith(".json"))) {
			return !absoluteCargoPath(value);
		}
		if (/^(?:sparse\+)?(?:https?|ssh|git):\/\/\S+$/.test(value)) return false;
		if (absoluteCargoPath(value) && !/\s/.test(value)) return false;
		// Cargo aliases can pass path-taking flags even when the operand is a bare filename.
		return /[\\/]|^(?:sparse\+)?file:|(?:^|\s)(?:-L|--sysroot|--remap-path-prefix|--html-(?:in-header|before-content|after-content))/.test(
			value,
		);
	}
	if (Array.isArray(value)) return value.some((item) => cargoConfigUsesRelativePaths(item, key));
	if (value !== null && typeof value === "object")
		return Object.entries(value).some(
			([name, item]) => (name === "relative" && item === true) || cargoConfigUsesRelativePaths(item, name),
		);
	return false;
}

type CargoConfig = [provenance: string, text: string | null, location: string[] | null];

/** Cargo's configuration as {@link cargoConfigs} finds it, or why it cannot name a cache input. */
export type CargoConfigs = CargoConfig[] | { uncached: string };

const OVERRIDDEN_LOCK = { uncached: "it uses a Cargo lockfile override" };

/**
 * Cargo config text in discovery order with stable provenance, or why it cannot name a cache input. `memo`, one per
 * checkout, holds what each Cargo home found, so a run reads the files once for all its tasks; a check that they
 * still hold passes none.
 */
export function cargoConfigs(top: string, env: NodeJS.ProcessEnv, memo?: Map<string, CargoConfigs>): CargoConfigs {
	if (env.CARGO_RESOLVER_LOCKFILE_PATH !== undefined) return OVERRIDDEN_LOCK;
	// Cargo resolves a relative home from the directory it runs in.
	const user = process.platform === "win32" ? env.USERPROFILE : env.HOME;
	const home = env.CARGO_HOME ? resolve(top, env.CARGO_HOME) : user ? resolve(top, user, ".cargo") : null;
	let found = memo?.get(home ?? "");
	if (found === undefined) {
		found = discoverCargoConfigs(top, home);
		memo?.set(home ?? "", found);
	}
	return found;
}

interface CargoInclude {
	path: string;
	optional: boolean;
}

function cargoInclude(item: unknown): CargoInclude | null {
	const table = typeof item === "string" ? { path: item } : item;
	if (!table || typeof table !== "object" || !("path" in table)) return null;
	if (Object.keys(table).some((key) => key !== "path" && key !== "optional")) return null;
	const { path } = table;
	const optional = "optional" in table ? table.optional : false;
	// Reject rooted and drive-relative Windows paths on every host. Rust's Path::extension needs a stem.
	if (
		typeof path !== "string" ||
		typeof optional !== "boolean" ||
		path.includes("\0") ||
		/^(?:[a-z]:|[\\/])/i.test(path) ||
		!/[^\\/]\.toml$/.test(path)
	)
		return null;
	return { path, optional };
}

const CONFIG_NAMES = ["config", "config.toml"];
// Bound work independently for a deep stack and a wide graph. A repeated node is never expanded twice.
const MAX_INCLUDE_DEPTH = 64;
const MAX_INCLUDES = 256;
const INCLUDE_LIMIT = { uncached: "the Cargo configuration exceeds the include traversal limit" };

function missing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** A native relative path below root, including when root itself is a link. */
function confined(root: string, file: string): string {
	const path = relative(root, file);
	if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) throw new Error("outside Cargo config root");
	return path;
}

function hasLink(root: string, path: string): boolean {
	let current = root;
	for (const part of path.split(sep)) {
		if (!part || part === ".") continue;
		current = join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch (error) {
			if (missing(error)) return false;
			throw error;
		}
	}
	return false;
}

/**
 * Follow links one component at a time, including for missing files. This checks the parent before probing a
 * child, and lets selection see each link and target even when the last hop is dangling. Only a missing ordinary
 * component can mean an optional file is absent.
 */
function cargoFile(root: string, path: string, paths?: Set<string>): string | null {
	let links = 0;
	const follow = (base: string, name: string): string | null => {
		const target = confined(root, resolve(base, name));
		paths?.add(target.split(sep).join("/"));
		let current = base;
		const parts = name.split(sep);
		for (const [index, part] of parts.entries()) {
			if (!part || part === ".") continue;
			const next = join(current, part);
			const rel = confined(root, next);
			if (index === parts.length - 1) paths?.add(rel.split(sep).join("/"));
			let info: Stats;
			try {
				info = lstatSync(next);
			} catch (error) {
				if (missing(error)) {
					const rest = parts.slice(index).join(sep);
					if (rest !== "") paths?.add(confined(root, resolve(current, rest)).split(sep).join("/"));
					return null;
				}
				throw error;
			}
			if (info.isSymbolicLink()) {
				paths?.add(rel.split(sep).join("/"));
				// Linux path_resolution(7) permits at most 40 symlinks for one pathname.
				if (++links > 40) throw new Error("too many symlinks");
				const link = readlinkSync(next);
				const dest = isAbsolute(link) ? follow(root, confined(root, link)) : follow(current, link);
				if (dest === null) {
					const rest = parts.slice(index + 1).join(sep);
					if (rest !== "")
						paths?.add(
							confined(root, resolve(current, link, rest))
								.split(sep)
								.join("/"),
						);
					throw new Error("dangling symlink");
				}
				current = dest;
			} else {
				current = next;
			}
		}
		return current;
	};
	const file = follow(root, path);
	if (file === null) return null;
	const canonical = realpathSync(file);
	const rel = confined(root, canonical);
	paths?.add(rel.split(sep).join("/"));
	return canonical;
}

/**
 * Key one config and its includes in discovery order. Selection uses the same walk, keeping paths even on
 * failure and continuing with readable siblings. Never put file contents or absolute paths in diagnostics.
 */
function cargoConfigTree(top: string, root: string, file: string, origin: string, paths?: Set<string>): CargoConfigs {
	const found: CargoConfig[] = [];
	const seen = new Set<string>();
	const names = new Set<string>();
	const canonicalRoot = realpathSync(root);
	let count = 0;

	function visit(path: string, optional: boolean, depth: number): { uncached: string } | undefined {
		const invalid = { uncached: `it cannot fingerprint the Cargo configuration ${origin}` };
		try {
			const logical = resolve(root, path);
			const rel = confined(root, logical);
			const label = depth === 0 ? origin : `${origin}:include:${rel.split(sep).map(encodeURIComponent).join("/")}`;
			// A host's own config may itself be a managed link (for instance into the Nix store).
			// Only these fixed host filenames predate confinement. Always confine repo files and includes.
			const hostConfig = depth === 0 && root !== top && !paths;
			const canonical = hostConfig
				? lstatSync(file, { throwIfNoEntry: false })
					? realpathSync(file)
					: null
				: cargoFile(canonicalRoot, path, paths);
			if (names.has(label)) return invalid;
			names.add(label);
			if (canonical === null) {
				if (!optional) return { uncached: `missing required Cargo include ${label}` };
				if (depth > 0) found.push([label, null, null]);
				return;
			}
			if (seen.has(canonical) || !statSync(canonical).isFile()) return invalid;
			seen.add(canonical);
			const text = readFileSync(canonical, "utf8");
			const { include, ...settings } = parseToml(text);
			if (!paths) {
				if ((settings.resolver as Record<string, unknown> | undefined)?.["lockfile-path"] !== undefined)
					return OVERRIDDEN_LOCK;
				let location: string[] | null = null;
				if (cargoConfigUsesRelativePaths(settings)) {
					const dir = dirname(logical);
					const realDir = realpathSync(dir);
					location = [top, dir, realDir];
					if (depth > 0 && realDir !== dirname(canonical)) location.push(dirname(canonical));
				}
				found.push([label, text, location]);
			}
			if (include === undefined) return;
			if (!Array.isArray(include)) return invalid;
			for (const item of include) {
				if (depth >= MAX_INCLUDE_DEPTH || ++count > MAX_INCLUDES) {
					return INCLUDE_LIMIT;
				}
				const spec = cargoInclude(item);
				if (spec === null) {
					if (paths) continue;
					return { uncached: `invalid include in Cargo configuration ${label}` };
				}
				// Keep the logical parent (even for a linked file). Cargo normalizes `..` before opening
				// an include, unless doing so would cross a directory link whose physical target differs.
				const rawChild = `${dirname(path)}${sep}${spec.path.split("/").join(sep)}`;
				const dotdot = spec.path.split(/[\\/]/).includes("..");
				const linkedParent = dotdot && hasLink(canonicalRoot, dirname(rawChild));
				if (linkedParent && !paths) return invalid;
				const child = dotdot && !linkedParent ? relative(root, resolve(root, rawChild)) : rawChild;
				const failure = visit(child, spec.optional, depth + 1);
				if (failure && (!paths || failure === INCLUDE_LIMIT)) return failure;
			}
		} catch {
			return invalid;
		}
	}
	return visit(confined(root, file), true, 0) ?? found;
}

/** Files a repository config can read, or null to select conservatively when the walk exceeded its budget. */
export function cargoIncludePaths(top: string): string[] | null {
	const paths = new Set<string>();
	for (const name of CONFIG_NAMES) {
		const tree = cargoConfigTree(top, top, join(top, ".cargo", name), `repo:${name}`, paths);
		if (tree === INCLUDE_LIMIT) return null;
	}
	return [...paths].sort();
}

/** The Cargo configuration of the checkout at `top` and its ancestors, then of the Cargo home `home`. */
function discoverCargoConfigs(top: string, home: string | null): CargoConfigs {
	const dirs: [string, string][] = [];
	for (let dir = top, depth = 0; ; dir = dirname(dir), depth++) {
		dirs.push([depth === 0 ? "repo" : `parent:${depth}`, join(dir, ".cargo")]);
		if (dirname(dir) === dir) break;
	}
	if (home !== null) dirs.push(["home", home]);

	let canonicalHome: string | null = null;
	try {
		if (home !== null) canonicalHome = realpathSync(home);
	} catch {}
	const found: CargoConfig[] = [];
	const ancestorDirs = new Map<string, string>();
	for (const [origin, dir] of dirs) {
		// Cargo reads a home that is also an ancestor once, at the ancestor's place.
		if (origin === "home" && ancestorDirs.has(dir)) continue;
		let canonical: string;
		try {
			canonical = realpathSync(dir);
			if (origin === "repo") confined(realpathSync(top), canonical);
		} catch (error) {
			if (missing(error)) continue;
			return { uncached: `it cannot fingerprint the Cargo configuration at ${origin}` };
		}
		let provenance = origin;
		if (origin !== "home") {
			ancestorDirs.set(dir, canonical);
			// Keep home keys independent of checkout depth without changing Cargo's precedence.
			if (dir === home || canonical === canonicalHome) provenance = "home";
		} else if ([...ancestorDirs.values()].includes(canonical)) provenance = "home:ancestor-link";
		for (const name of CONFIG_NAMES) {
			const tree = cargoConfigTree(top, origin === "repo" ? top : dir, join(dir, name), `${provenance}:${name}`);
			if ("uncached" in tree) return tree;
			found.push(...tree);
		}
	}
	return found;
}

const CARGO_PATTERN = /(?:^|\/)(?:Cargo\.(?:toml|lock)|\.cargo(?:\/.*)?)$/;
/** What makes a repository a Cargo one: a nested manifest may be only a fixture, but a lockfile marks a real workspace. */
export const CARGO_REPO_PATTERN = /^(?:Cargo\.toml|\.cargo\/config(?:\.toml)?)$|(?:^|\/)Cargo\.lock$/;
const RUST_PATTERN = /\.rs$|(?:^|\/)rust-toolchain(?:\.toml)?$/;

/**
 * A wrapper may run Cargo without naming it. Count Rust inputs as evidence only in a Cargo repository,
 * since standalone rustc and rustfmt never read Cargo's configuration.
 */
export function usesCargo(task: ManifestTask, files: Iterable<TreeFile>, hasCargoRepo: boolean): boolean {
	if (task.workspace === "cargo" || task.caches.includes("mbx") || /\b(?:cargo|mbx)\b/.test(task.run)) return true;
	if ([...Object.keys(task.environment), ...task.pass].some((name) => /^CARGO_/i.test(name))) return true;
	const suggestsCargo = (path: string) => CARGO_PATTERN.test(path) || (hasCargoRepo && RUST_PATTERN.test(path));
	const patterns = [...(task.paths ?? []), ...task.inputs, ...Object.values(task.unitInputs).flat()];
	if (patterns.some(suggestsCargo)) return true;
	// A whole tree may hold a Rust fixture no task builds, but a lockfile marks a workspace something does.
	const read =
		task.paths === null && task.workspace === null ? (path: string) => CARGO_REPO_PATTERN.test(path) : suggestsCargo;
	for (const { path } of files) if (read(path)) return true;
	return false;
}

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

/**
 * Git's mode for a regular file: its owner's execute bit, the only one Git records, or on Windows, whose files have
 * none, the mode `recorded` for it.
 */
export function regularMode(mode: number, recorded: string | undefined): string {
	if (process.platform === "win32") return recorded?.startsWith("100") ? recorded : "100644";
	return mode & 0o100 ? "100755" : "100644";
}

/** A task digest entry, preserving the original encoding for tracked files. */
export function fileKey({ path, mode, oid, untracked }: TreeFile): string[] {
	return untracked ? [path, mode, oid, "untracked"] : [path, mode, oid];
}

/** The id of a submodule whose working tree holds changes no commit does, which no digest can name. */
export const DIRTY = "dirty";

/** A working tree's files, and each path Git listed with its {@link stamp} from before Git compared or hashed it. */
export interface Tree {
	files: TreeFile[];
	stamps: ReadonlyMap<string, string | null>;
}

/**
 * What `lstat` says of the file at `path` under `top`, or null where there is none: an edit, a replacement, or a mode
 * change changes it, so a file whose stamp holds still has the content its id was read from.
 */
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
 * Every file of the working tree at `top` that Git tracks or would add, sorted by path, with the ids Git gives
 * them: the index's where the file matches it byte for byte, so a clean checkout reads no file, and hashed from the
 * working tree's own bytes, without Git's filters, where it is modified, untracked, or one whose bytes checkout may
 * convert. Ignored and deleted files and untracked nested repositories are left out, and with `tracked` every
 * untracked file. Each listed path is stamped before Git compares or hashes it, so an edit after its id was read
 * changes its stamp.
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
			if (path.includes("\n")) throw new Error(`cannot hash ${JSON.stringify(path)}, whose name holds a newline`);
			const file = { path, mode: regularMode(info.mode, indexed.get(path)?.mode), oid: "" };
			regular.push(file);
			files.set(path, file);
		}
	}
	if (regular.length > 0) {
		// Unfiltered, so a file whose bytes differ from its commit's, such as with CRLF endings, never matches it.
		const paths = regular.map((file) => file.path).join("\n");
		const oids = git(top, ["hash-object", "--no-filters", "--stdin-paths"], { input: paths }).split("\n");
		regular.forEach((file, index) => {
			file.oid = oids[index]!;
		});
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

/** The Nix system this host builds for, as a flake's outputs name it. */
export function nixSystem(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
	const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
	const os = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
	if (cpu === null || os === null)
		throw new Error(`quest supports Nix on x64 and arm64 Linux and macOS, not ${arch} ${platform}`);
	return `${cpu}-${os}`;
}

interface ShellTarget {
	nix: string;
	top: string;
	name: string;
}

const shellAttribute = (name: string) => `devShells.${nixSystem()}.${name}`;

/** Only the default shell may use `nix develop`'s fallback to a package of the same name. */
export function shellInstallable(top: string, name: string): string {
	return name === "default" ? top : `${top}#${shellAttribute(name)}`;
}

type ShellLookup = ShellTarget & { env: NodeJS.ProcessEnv };

/**
 * How long to wait for another process to evaluate or capture the same shell, which can download its whole closure,
 * before doing it here too; 0 to never take turns.
 */
interface ShellPatience {
	lockTimeoutMs?: number;
}

const SHELL_LOCK_TIMEOUT_MS = 5 * 60_000;

/**
 * Run `lookup`, which checks the cache before filling it, while no other process fills `key`, so agents missing at once
 * share one evaluation. The lock only saves work: a process that had to wait reads the cache once it is free, and
 * should the holder have left nothing there, as for a shell no cache can keep, does its own work beside the other
 * waiters rather than in a queue. One that cannot take the lock does the same.
 */
async function shellTurn<T>(
	{ name, env, lockTimeoutMs = SHELL_LOCK_TIMEOUT_MS }: ShellLookup & ShellPatience,
	key: string,
	lookup: () => Promise<T>,
): Promise<T> {
	const root = privateCacheRoot(env, "quest test waits on the locks it holds");
	const lock = join(privateDirectory(join(root, "dev-shell-lock")), key);
	let waited = false;
	let token: string;
	try {
		token = await waiting(
			() => {
				try {
					return acquire(lock, `the ${name} dev shell`);
				} catch (error) {
					waited = true;
					throw error;
				}
			},
			{ timeoutMs: lockTimeoutMs },
		);
	} catch (error) {
		process.stderr.write(`quest: loading the ${name} dev shell without its lock: ${(error as Error).message}\n`);
		return lookup();
	}
	const release = () => {
		try {
			unlock(lock, token);
		} catch (error) {
			// Someone cleared the cache directory meanwhile, and the lookup stands without the lock.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
	if (waited) {
		release();
		return lookup();
	}
	try {
		return await lookup();
	} finally {
		release();
	}
}

/**
 * The store path of the derivation of the flake's shell `name`, which pins every tool a Nix task in it runs with and
 * tells whether an entered shell is that one; for `default`, trying the outputs `nix develop` tries in its order. `path-info
 * --derivation` answers from Nix's evaluation cache like `nix develop` does, about 60 ms warm, where `nix eval
 * ...drvPath` re-evaluates the flake for 2 to 3 s on every run.
 */
export function devShell({ nix, top, name, env, flake = top }: ShellLookup & { flake?: string }): string {
	const outputs = [shellAttribute(name)];
	if (name === "default") {
		const system = nixSystem();
		outputs.push(`devShell.${system}`, `packages.${system}.default`, `defaultPackage.${system}`);
	}
	for (const output of outputs) {
		const result = spawnSync(nix, ["path-info", "--derivation", `${flake}#${output}`], {
			cwd: top,
			env,
			encoding: "utf8",
			maxBuffer: 1 << 24,
		});
		if (result.error) throw result.error;
		if (result.status === 0) {
			const drv = result.stdout.trim();
			if (/^\/\S+\.drv$/.test(drv)) return drv;
		}
		if (result.status !== 0 && /does not provide attribute/.test(result.stderr)) continue;
		throw new Error(`cannot evaluate ${output} to identify the dev shell:\n${result.stderr.trim()}`);
	}
	throw new Error(`the flake provides none of ${outputs.join(", ")} for nix develop to enter`);
}

// mkFlake only checks whether these exist. A manifest edit must neither select every Nix task nor
// evict its shell. rust-toolchain.toml is different: mkFlake reads the selected toolchain from it.
const SHELL_PROBES = new Set([
	"Cargo.toml",
	"package.json",
	"tsconfig.json",
	"pyproject.toml",
	"biome.jsonc",
	"biome.json",
	".github",
	".taplo.toml",
	"taplo.toml",
]);

/** A tracked file of the directory `input` a relative path input names, keyed by the id Git gives its working bytes. */
interface PathFile extends TreeFile {
	input: string;
}

/**
 * Every tracked file of the directories relative path inputs in `lock` name, or null when no copy of the checkout
 * reproduces one: absolute, outside the checkout, chained from another input, an uninitialized or nested submodule, a
 * link out of its input, or an empty directory. Also null while the checkout's own tracked files match its commit.
 * A relative input inherits the parent flake's Git filtering, so untracked files are left out.
 */
function shellPaths(top: string, lock: string, gitlinks: Map<string, boolean>) {
	const paths = new Map<string, PathFile>();
	if (!lock.includes('"path"') && !lock.includes("\\u")) return paths;
	let nodes: Record<string, { locked?: { type?: string; path?: string }; parent?: string[] }> | undefined;
	try {
		({ nodes } = JSON.parse(lock));
	} catch {
		// Leave a broken lock for the live evaluation to report.
		return null;
	}
	if (!nodes) return null;
	const inputs = new Set<string>();
	for (const node of Object.values(nodes)) {
		if (node.locked?.type !== "path") continue;
		const path = node.locked.path;
		if (typeof path !== "string" || !path || isAbsolute(path) || node.parent?.length) return null;
		const full = resolve(top, path);
		const dir = relative(top, full);
		if (!dir || dir === ".." || dir.startsWith(`..${sep}`) || !existsSync(full) || realpathSync(full) !== full)
			return null;
		// Git would list the parent's files from an uninitialized submodule's empty directory.
		if (gitlinks.has(dir) && !existsSync(join(full, ".git"))) return null;
		inputs.add(dir.split(sep).join("/"));
	}
	if (!inputs.size) return paths;
	// While the checkout's own tracked files match its commit, Nix fetches that commit's submodules rather than their
	// working trees, and its evaluation cache already serves a repeated lookup. An unborn HEAD has no commit to match.
	try {
		git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	} catch (error) {
		if (error instanceof GitError && error.status === 1) return null;
		throw error;
	}
	if (!git(top, ["diff", "--name-only", "HEAD", "--ignore-submodules=all"])) return null;
	let format: string | undefined;
	for (const input of inputs) {
		const full = join(top, input);
		let entries: TreeFile[];
		if (gitlinks.has(input)) {
			gitlinks.set(input, false);
			// Clean files keep the index's ids, so a hit reads none of the submodule's files.
			entries = treeFiles(full, { tracked: true }).files;
		} else {
			format ??= git(top, ["rev-parse", "--show-object-format"]);
			entries = [];
			for (const path of git(full, ["ls-files", "-z"]).split("\0")) {
				if (!path) continue;
				const info = lstatSync(join(full, path), { throwIfNoEntry: false });
				if (!info) continue;
				// A nested gitlink checks out as a directory.
				if (!info.isFile() && !info.isSymbolicLink()) return null;
				const bytes = info.isSymbolicLink()
					? Buffer.from(readlinkSync(join(full, path)))
					: readFileSync(join(full, path));
				const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o100 ? "100755" : "100644";
				entries.push({ path, mode, oid: blobId(bytes, format) });
			}
		}
		if (!entries.length) return null;
		for (const entry of entries) {
			if (entry.mode === "160000") return null;
			if (entry.mode === "120000") {
				// A link out of the input reads bytes no key covers.
				const target = readlinkSync(join(full, entry.path), "utf8");
				if (posix.isAbsolute(target) || !inside(posix.join(posix.dirname(entry.path), target))) return null;
			}
			const path = `${input}/${entry.path}`;
			paths.set(path, { ...entry, path, input });
		}
	}
	return paths;
}

/** Whether `path`, relative to a directory, stays inside it. */
function inside(path: string): boolean {
	return !posix.isAbsolute(path) && path !== ".." && !path.startsWith("../");
}

/** The id Git gives a blob of `bytes` under the object `format`. */
function blobId(bytes: Buffer, format: string): string {
	return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** The working bytes (or link target) of `file` under `top` if they still have the id its key recorded. */
function readPathFile(top: string, { path, mode, oid }: PathFile): Buffer | undefined {
	const full = join(top, path);
	let bytes: Buffer;
	try {
		bytes = mode === "120000" ? Buffer.from(readlinkSync(full)) : readFileSync(full);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== undefined) return undefined;
		throw error;
	}
	return blobId(bytes, oid.length === 64 ? "sha256" : "sha1") === oid ? bytes : undefined;
}

/** Snapshot exactly the working bytes the filtered flake will see, with Git deciding membership. */
function shellInputs(top: string, patterns: string[]) {
	const files = new Map<string, { bytes: Buffer; executable: boolean }>();
	const present = new Map<string, "file" | "directory">();
	// A declared gitlink must be covered by a relative input before we can reproduce it.
	const gitlinks = new Map<string, boolean>();
	for (const entry of git(top, ["ls-files", "--stage", "-z"]).split("\0")) {
		if (!entry) continue;
		const path = entry.slice(entry.indexOf("\t") + 1);
		const root = path.split("/", 1)[0]!;
		const include = path === "rust-toolchain.toml" || patterns.some((pattern) => matches(pattern, path));
		if (entry.startsWith("160000 ")) {
			gitlinks.set(path, include || SHELL_PROBES.has(root));
			continue;
		}
		if (!include && (!SHELL_PROBES.has(root) || present.has(root))) continue;
		const full = join(top, path);
		const info = lstatSync(full, { throwIfNoEntry: false });
		if (!info) continue;
		// Don't follow links in the filtered tree.
		if (!info.isFile() || realpathSync(full) !== full) return null;
		if (SHELL_PROBES.has(root)) present.set(root, root === path ? "file" : "directory");
		if (include) files.set(path, { bytes: readFileSync(full), executable: !!(info.mode & 0o100) });
	}
	// Without a tracked lock Nix can resolve new versions without a working-tree edit.
	if (!files.has("flake.nix") || !files.has("flake.lock")) return null;
	const paths = shellPaths(top, files.get("flake.lock")!.bytes.toString(), gitlinks);
	if ([...gitlinks.values()].includes(true)) return null;
	return paths && { files, present, paths };
}

const PROBE =
	/\b(?:pathExists|readDir|readFileType|tryEval|pathIsDirectory|pathIsRegularFile|pathType|maybeMissing)\b/g;

/**
 * A successful comparison cannot distinguish a negative existence check from no check at all.
 * Keep custom probes live, including those in imported expressions. Quest itself imports mkFlake
 * locally, whose sole probe helper reads the root names above. In a file of the path input `input`, whose
 * whole tracked tree is keyed, a probe of a literal relative path that stays inside the input is covered.
 */
function customProbe(path: string, bytes: Buffer, input?: string): boolean {
	let source = bytes.toString();
	if (path === "nix/mk-flake.nix") {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: Nix interpolation
		source = source.replace('has = path: builtins.pathExists (self + "/${path}");', "");
		// An added or computed probe in the helper also needs a key before it can be reused.
		for (const name of [...SHELL_PROBES, "rust-toolchain.toml"]) source = source.replaceAll(`has "${name}"`, "");
		if (/\bhas\b/.test(source)) return true;
	}
	for (const match of source.matchAll(PROBE)) {
		if (input === undefined || match[0] === "tryEval" || match[0] === "maybeMissing") return true;
		const literal = /^\s+(\.\.?\/[\w.+\-/]*)(?=[\s;)\]}]|$)/.exec(source.slice(match.index + match[0].length));
		if (!literal || !inside(posix.relative(input, posix.join(posix.dirname(path), literal[1]!)))) return true;
	}
	return false;
}

interface SpawnOutput {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Run a subprocess asynchronously so independent Nix shell lookups and captures run concurrently. */
function spawnAsync(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<SpawnOutput> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
		child.once("error", reject);
		child.once("close", (status) =>
			resolve({
				status,
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8"),
			}),
		);
	});
}

async function devShellAsync({ nix, top, name, env, flake = top }: ShellLookup & { flake?: string }): Promise<string> {
	const outputs = [shellAttribute(name)];
	if (name === "default") {
		const system = nixSystem();
		outputs.push(`devShell.${system}`, `packages.${system}.default`, `defaultPackage.${system}`);
	}
	for (const output of outputs) {
		const result = await spawnAsync(nix, ["path-info", "--derivation", `${flake}#${output}`], {
			cwd: top,
			env,
		});
		if (result.status === 0) {
			const drv = result.stdout.trim();
			if (/^\/\S+\.drv$/.test(drv)) return drv;
		}
		if (result.status !== 0 && /does not provide attribute/.test(result.stderr)) continue;
		throw new Error(`cannot evaluate ${output} to identify the dev shell:\n${result.stderr.trim()}`);
	}
	throw new Error(`the flake provides none of ${outputs.join(", ")} for nix develop to enter`);
}

/** Reuse a checkout's shell derivation only after its declared sources alone reproduced it. */
export async function cachedDevShell(
	options: ShellLookup &
		ShellPatience & {
			patterns: string[];
			useCache: boolean;
		},
): Promise<string> {
	const { nix, env, patterns } = options;
	if (!options.useCache || ["NIX_CONFIG", "NIX_USER_CONF_FILES", "NIX_REMOTE"].some((name) => env[name] !== undefined))
		return devShellAsync(options);
	const top = nativeRealpath(options.top);
	const inputs = shellInputs(top, patterns);
	if (!inputs) return devShellAsync(options);
	const { files, present, paths } = inputs;
	// Every worktree of a clone shares entries: the filtered evaluation below proved the declared files alone
	// give the derivation. Distinct clones still keep their own.
	const repository = git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const key = digest({
		version: 3,
		repository: nativeRealpath(repository),
		nix: nativeRealpath(nix),
		// NixOS sets it on every host. Pure flake evaluation ignores it, but keying on it costs nothing.
		nixPath: env.NIX_PATH ?? null,
		system: nixSystem(),
		output: options.name,
		patterns,
		present: [...present],
		// Each path input's whole tracked tree, so membership keys any existence check inside it.
		paths: paths.size ? [...paths.values()].map(fileKey) : undefined,
		files: [...files].map(([path, { bytes, executable }]) => [
			path,
			executable,
			createHash("sha256").update(bytes).digest("hex"),
		]),
	});
	const root = privateCacheRoot(env, "quest test trusts the dev shell it identifies");
	const cache = sqliteCache(
		join(root, "dev-shell-drv.sqlite"),
		(value) => (typeof value === "string" && /^\/\S+\.drv$/.test(value) ? value : undefined),
		DEV_SHELL_ENV_LIMIT,
		join(root, "dev-shell-drv"),
	);
	try {
		const hit = await cache.get(key);
		if (hit && existsSync(hit)) return hit;
		const reusable = ![...files].some(([path, { bytes }]) => customProbe(path, bytes));
		// Its turn reads the files again, since the checkout can change during the wait.
		if (reusable && options.lockTimeoutMs !== 0) {
			cache.close?.();
			return shellTurn(options, key, () => cachedDevShell({ ...options, lockTimeoutMs: 0 }));
		}

		// Do not hold the SQLite handle while Nix evaluates and builds the shell.
		cache.close?.();
		const drv = await devShellAsync(options);
		// Nix can reject a path: flake with a symlinked ancestor, such as /tmp on macOS.
		const dir = nativeRealpath(mkdtempSync(join(tmpdir(), "quest-flake-")));
		try {
			for (const [path, kind] of present) {
				if (files.has(path) || paths.has(path)) continue;
				if (kind === "directory") mkdirSync(join(dir, path));
				// pathExists sees the placeholder, but readFile rejects NUL. An empty file can parse as
				// valid TOML and mask a content dependency until a later edit changes a default.
				else writeFileSync(join(dir, path), "\0");
			}
			for (const [path, { bytes, executable }] of files) {
				const dest = join(dir, path);
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, bytes, { mode: executable ? 0o755 : 0o644 });
			}
			for (const file of paths.values()) {
				const { path, mode, input } = file;
				if (files.has(path)) continue;
				const bytes = readPathFile(top, file);
				// An edit since the key was read leaves no snapshot to check or cache, so this lookup stays live.
				if (!bytes) return drv;
				// A probe the key doesn't cover can never be reused, so skip the filtered evaluation.
				if (mode !== "120000" && customProbe(path, bytes, input)) return drv;
				const dest = join(dir, path);
				mkdirSync(dirname(dest), { recursive: true });
				if (mode === "120000") symlinkSync(bytes.toString(), dest);
				else writeFileSync(dest, bytes, { mode: mode === "100755" ? 0o755 : 0o644 });
			}
			let filtered: string;
			try {
				// TMPDIR may itself be inside a Git checkout. Read the snapshot as a plain tree.
				filtered = await devShellAsync({ ...options, top: dir, flake: `path:${dir}` });
			} catch (error) {
				if (paths.size) return drv;
				throw new Error(
					`cannot reproduce the dev shell with [repo] shell inputs alone. Add missing files to [repo] shell in quest.toml.\n${error}`,
				);
			}
			// A relative input can embed its parent store path, which changes when the snapshot omits files.
			if (filtered !== drv && paths.size) return drv;
			if (filtered !== drv)
				throw new Error(
					`the dev shell depends on files outside [repo] shell or captures self directly (${drv} vs ${filtered}). Declare its inputs in quest.toml or avoid embedding self.`,
				);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		if (reusable) await cache.set(key, drv);
		return drv;
	} finally {
		cache.close?.();
	}
}

/**
 * The variables of the derivation `drv`, read from the store with no evaluation, that `nix develop` exports as they
 * are: all but its name and output paths, which it rewrites, and the list of those outputs.
 */
export function shellVariables(nix: string, drv: string, env: NodeJS.ProcessEnv): Record<string, string> {
	const result = spawnSync(nix, ["derivation", "show", drv], { env, encoding: "utf8", maxBuffer: 1 << 24 });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`cannot read the dev shell's derivation ${drv}:\n${result.stderr.trim()}`);
	// Newer Nix nests the derivations under `derivations`; older Nix keys them at the top.
	const shown = JSON.parse(result.stdout) as Record<string, unknown>;
	const derivations = (shown.derivations ?? shown) as Record<string, { env?: Record<string, string> }>;
	const [only] = Object.values(derivations);
	if (only?.env === undefined) throw new Error(`nix derivation show ${drv} printed no derivation`);
	const rewritten = new Set(["name", "outputs", ...(only.env.outputs ?? "out").split(" ")]);
	return Object.fromEntries(Object.entries(only.env).filter(([name]) => !rewritten.has(name)));
}

/** Variables `nix develop` points at a directory of its session's, which it removes as the session ends. */
const SESSION = ["TMPDIR", "TEMP", "TEMPDIR", "TMP"];

/** Variables Bash or `nix develop` set for the session alone, which describe no shell a task runs in. */
const TRANSIENT = ["NIX_BUILD_TOP", "PWD", "OLDPWD", "SHLVL", "_"];

/** What separates a dev shell's hook output from the environment `env -0` prints after it. */
const MARK = "\0quest-env\0";

/** Schema version of cached dev-shell environment deltas; raise whenever the delta shape or semantics change. */
export const DEV_SHELL_ENV_SCHEMA_VERSION = 3;

/**
 * The variable a repository's dev shell sets to its root. `IN_NIX_SHELL` alone cannot tell this repository's dev
 * shell from another's, whose toolchain would then run the task.
 */
export const DEV_SHELL = "QUEST_DEV_SHELL";

/**
 * Stable non-secret caller variables passed to `nix develop` when capturing a dev shell's environment delta and
 * hashed into its cache key. Everything secret or session-ephemeral stays out of the capture subprocess and is
 * merged live from the caller's environment at runtime.
 */
export const SHELL_STABLE_VARIABLES = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"CARGO_HOME",
	"CARGO_TARGET_DIR",
	"CARGO_BUILD_TARGET_DIR",
	"CARGO_BUILD_JOBS",
	"NIX_USER_CONF_FILES",
	"NIX_REMOTE",
	"NIX_SSL_CERT_FILE",
	"SSL_CERT_FILE",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CONFIG_DIRS",
	"XDG_DATA_DIRS",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
];

/** Path-list variables whose dev-shell additions prepend to the caller's live value rather than replacing it. */
const PREPEND_VARIABLES = new Set(["PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"]);

/** Live task variables excluded from disk-backed shell capture. */
export const SHELL_LIVE_VARIABLES = [
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
	"NIX_CONFIG",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"TERM",
	"TMPDIR",
	"TEMP",
	"TMP",
];

const SENSITIVE_OR_EPHEMERAL_NAMES = new Set([...SHELL_LIVE_VARIABLES, ...SESSION, ...TRANSIENT]);

/** Prefixes of secret or session-ephemeral variables never persisted in a dev-shell env delta. */
export const SHELL_LIVE_PREFIXES = ["AWS_", "QUEST_GATE_", "MBX_"];

/** Suffixes identifying credential or session variables never persisted to disk, even if a hook exports them. */
const SENSITIVE_NAME_PATTERN =
	/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|AUTH_SOCK|SESSION_ID|THREAD_ID)$/;

/** Whether `name` is a secret, session-ephemeral, or transient variable that must never be cached on disk. */
export function isSensitiveOrEphemeralEnv(name: string): boolean {
	const upper = name.toUpperCase();
	if (SENSITIVE_OR_EPHEMERAL_NAMES.has(upper) || SENSITIVE_OR_EPHEMERAL_NAMES.has(name)) return true;
	if (SHELL_LIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
	return SENSITIVE_NAME_PATTERN.test(upper);
}

/** Non-secret environment delta produced by a repository's dev shell relative to its sanitized base environment. */
interface DevShellEnvDelta {
	version: number;
	kind: "delta";
	/** Variables added or replaced by the dev shell. */
	set: Record<string, string>;
	/** Path-list prefixes prepended by the dev shell (joined with `delimiter` ahead of the caller's live value). */
	prepend: Record<string, string>;
	/** Non-secret base variables explicitly unset by the dev shell. */
	unset: string[];
	/** The shim selected by Quest's stock hook, if it ran and found one. */
	mbxShim: string | null;
	/**
	 * Variables the shell points at the checkout it was entered in, each set again for the checkout a delta applies
	 * to: {@link DEV_SHELL} to its root, as Quest's stock hook sets it, and each output, such as `out`, to
	 * `outputs/<name>` under it, as `nix develop` does.
	 */
	rooted: string[];
}

/** A shell whose hook exports a secret or session variable, which only a live `nix develop` reproduces. */
interface DevShellEnvLive {
	version: number;
	kind: "live";
}

/** What the dev-shell environment cache holds for a shell. */
type DevShellEnvEntry = DevShellEnvDelta | DevShellEnvLive;

/** Where the shell entered in the checkout at `top` points the {@link DevShellEnvDelta.rooted} variable `name`. */
function rootedValue(top: string, name: string): string {
	return name === DEV_SHELL ? top : join(top, "outputs", name);
}

/**
 * Minimal non-secret base environment passed to `nix develop` for shell capture: only {@link SHELL_STABLE_VARIABLES},
 * with any ephemeral `MBX_CARGO_SHIM_DIR` entry stripped from `PATH`.
 */
export function sanitizeShellBase(env: NodeJS.ProcessEnv): Record<string, string> {
	const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const allowed = new Set(SHELL_STABLE_VARIABLES.map(fold));
	return unshimmed(env, (name) => allowed.has(fold(name)));
}

/**
 * `env` with `PATH` under that one name. PowerShell and cmd name it `Path`, beside which a `PATH` set later would be a
 * second variable.
 */
export function foldPath(env: Record<string, string>): Record<string, string> {
	if (process.platform !== "win32") return env;
	return Object.fromEntries(
		Object.entries(env).map(([name, value]) => [name.toUpperCase() === "PATH" ? "PATH" : name, value]),
	);
}

/**
 * The variables of `env` that `keep` keeps, with the `MBX_CARGO_SHIM_DIR` entry `env` names stripped from `PATH`,
 * since Quest puts mbx's Cargo shim back in front of the dev shell's tools itself.
 */
export function unshimmed(
	env: NodeJS.ProcessEnv,
	keep: (name: string) => boolean = () => true,
): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && keep(name)) kept[name] = value;
	}
	const base = foldPath(kept);
	const shim = env.MBX_CARGO_SHIM_DIR?.replace(/[\\/]+$/, "");
	if (shim && base.PATH !== undefined) {
		const cleaned = base.PATH.split(delimiter)
			.filter((segment) => segment.replace(/[\\/]+$/, "") !== shim)
			.join(delimiter);
		if (cleaned === "") delete base.PATH;
		else base.PATH = cleaned;
	}
	return base;
}

/**
 * Extract only the non-secret environment delta `captured`, a shell entered in the checkout at `top`, introduces over
 * `base`, stripping any secret, session, or transient variable names so nothing sensitive is ever written to disk.
 */
export function diffShellEnvironment(
	base: Record<string, string>,
	captured: Record<string, string>,
	top: string,
): DevShellEnvDelta {
	const set: Record<string, string> = {};
	const prepend: Record<string, string> = {};
	const unset: string[] = [];
	for (const name of Object.keys(captured).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		const value = captured[name]!;
		const previous = base[name];
		if (previous === value) continue;
		if (PREPEND_VARIABLES.has(name)) {
			if (previous !== undefined && previous !== "" && value.endsWith(`${delimiter}${previous}`)) {
				prepend[name] = value.slice(0, value.length - previous.length - delimiter.length);
				continue;
			}
			if ((previous === undefined || previous === "") && value !== "") {
				prepend[name] = value;
				continue;
			}
		}
		set[name] = value;
	}
	for (const name of Object.keys(base).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		if (!(name in captured)) unset.push(name);
	}
	const tops = new Set([top, nativeRealpath(top)]);
	const rooted = [DEV_SHELL, ...(set.outputs ?? "out").split(" ")].filter(
		(name) => set[name] !== undefined && [...tops].some((each) => set[name] === rootedValue(each, name)),
	);
	for (const name of rooted) delete set[name];
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: null, rooted };
}

/**
 * Whether `delta`, captured in the checkout at `top`, holds for every checkout of the same shell: it names the
 * checkout nowhere outside its rooted variables, and only prepends to the caller's `PATH`, which therefore needs no
 * place in its key.
 */
function sharedShellEnvironment(delta: DevShellEnvDelta, top: string): boolean {
	if ("PATH" in delta.set || delta.unset.includes("PATH")) return false;
	const tops = [top, nativeRealpath(top)];
	return [...Object.values(delta.set), ...Object.values(delta.prepend)].every(
		(value) => !tops.some((each) => value.includes(each)),
	);
}

/**
 * Construct the runtime task environment of the checkout at `top` by merging `liveCarried` (supplying live
 * credentials, session IDs, and caller paths) with the cached non-secret `delta`.
 */
export function applyShellEnvironmentDelta(
	liveCarried: Record<string, string>,
	delta: DevShellEnvDelta,
	top: string,
): Record<string, string> {
	const merged: Record<string, string> = { ...foldPath(liveCarried) };
	for (const name of delta.unset) delete merged[name];
	Object.assign(merged, foldPath(delta.set));
	for (const name of delta.rooted) merged[name] = rootedValue(top, name);
	for (const [name, prefix] of Object.entries(delta.prepend)) {
		const current = merged[name];
		merged[name] = current ? `${prefix}${delimiter}${current}` : prefix;
	}
	return merged;
}

/**
 * Cache key for a dev-shell environment delta: `(schemaVersion, drvPath, canonicalTop, stableNonSecretHash)`, with no
 * checkout for one every checkout shares.
 */
export function devShellEnvKey(drvPath: string, top: string | null, sanitizedBase: Record<string, string>): string {
	const canonicalTop = top === null ? null : nativeRealpath(top);
	const stableEntries = Object.keys(sanitizedBase)
		.sort()
		.map((name) => {
			const value = sanitizedBase[name]!;
			return name === "HOME" ? [name, value, nativeRealpath(value)] : [name, value];
		});
	const stableNonSecretHash = digest({
		platform: process.platform,
		arch: process.arch,
		env: stableEntries,
	});
	return digest({
		schemaVersion: DEV_SHELL_ENV_SCHEMA_VERSION,
		drvPath,
		canonicalTop,
		stableNonSecretHash,
	});
}

/** Validate a persisted {@link DevShellEnvEntry}, returning `undefined` on any schema mismatch, corruption, or forbidden key. */
export function parseDevShellEnvEntry(value: unknown): DevShellEnvEntry | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.version !== DEV_SHELL_ENV_SCHEMA_VERSION) return undefined;
	const keys = Object.keys(raw).sort().join(" ");
	if (raw.kind === "live")
		return keys === "kind version" ? { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" } : undefined;
	if (raw.kind !== "delta" || keys !== "kind mbxShim prepend rooted set unset version") return undefined;
	if (raw.mbxShim !== null && (typeof raw.mbxShim !== "string" || !isAbsolute(raw.mbxShim))) return undefined;
	const readMap = (entry: unknown): Record<string, string> | undefined => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const out: Record<string, string> = {};
		for (const [name, item] of Object.entries(entry as Record<string, unknown>)) {
			if (name === "" || typeof item !== "string" || isSensitiveOrEphemeralEnv(name)) return undefined;
			out[name] = item;
		}
		return out;
	};
	const readNames = (entry: unknown): string[] | undefined => {
		if (!Array.isArray(entry)) return undefined;
		const names: string[] = [];
		for (const item of entry) {
			if (typeof item !== "string" || item === "" || isSensitiveOrEphemeralEnv(item)) return undefined;
			names.push(item);
		}
		return names;
	};
	const set = readMap(raw.set);
	const prepend = readMap(raw.prepend);
	const unset = readNames(raw.unset);
	const rooted = readNames(raw.rooted);
	if (set === undefined || prepend === undefined || unset === undefined || rooted === undefined) return undefined;
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: raw.mbxShim, rooted };
}

/**
 * The environment a command `nix develop` runs in the flake at `top` gets, starting from `base`, once the shell's
 * hook has run: what a keyed unit runs in directly, without entering the shell again. Its session's temporary
 * directories go back to `base`'s, since `nix develop` removes its own when the capture ends.
 */
async function shellEnvironment(
	{ nix, top, name }: ShellTarget,
	base: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
	const result = await spawnAsync(
		nix,
		["develop", shellInstallable(top, name), "--command", "sh", "-c", `printf '\\0quest-env\\0' && exec env -0`],
		{
			cwd: top,
			env: base,
		},
	);
	const mark = result.stdout.lastIndexOf(MARK);
	if (result.status !== 0 || mark < 0)
		throw new Error(
			`cannot capture the dev shell's environment for the task cache; pass --no-cache to run without it:\n${result.stderr.trim()}`,
		);
	const environment: Record<string, string> = {};
	for (const entry of result.stdout.slice(mark + MARK.length).split("\0")) {
		const at = entry.indexOf("=");
		if (at > 0) environment[entry.slice(0, at)] = entry.slice(at + 1);
	}
	for (const name of TRANSIENT) delete environment[name];
	for (const name of SESSION) {
		const value = base[name];
		if (value === undefined) delete environment[name];
		else environment[name] = value;
	}
	return environment;
}

// The stock hook is exported by nix develop as part of shellHook, including in flakes pinned to earlier Quest.
function usesMbxHook(env: Record<string, string>): boolean {
	return env.shellHook?.includes("quest_mbx_shim=$(mbx setup --status ") ?? false;
}

// Match nix/mbx-shell-hook.sh: the first line names the shim, and the exit code can report unrelated setup problems.
function installedMbxShim(top: string, env: Record<string, string>): string | null {
	const mbx = pathExecutable("mbx", env, process.platform);
	if (mbx === undefined) return null;
	const status = spawnSync(mbx, ["setup", "--status"], { cwd: top, env, encoding: "utf8" });
	if (status.error) throw status.error;
	const line = status.stdout.split("\n", 1)[0]!;
	const pathAt = line.indexOf(": /");
	if (pathAt < 0) return null;
	const shim = line.slice(pathAt + 2);
	try {
		accessSync(shim, constants.X_OK);
		return shim;
	} catch {
		return null;
	}
}

/** The shell to capture, as {@link cachedShellDelta} finds it. */
type ShellCapture = ShellTarget & { drvPath: string; env: NodeJS.ProcessEnv };

/** A dev shell's environment as {@link cachedShellEnvironment} reproduces it. */
interface ShellEnvironment {
	/** The live carried variables with the shell's over them, as a keyed unit runs in. */
	keyed: Record<string, string>;
	/** What the shell sets over any caller's environment, or null when only a live `nix develop` reproduces it. */
	delta: DevShellEnvDelta | null;
}

/** Reuse a sanitized shell delta when valid, or capture the shell in memory with the live carried inputs. */
export async function cachedShellEnvironment(
	options: ShellCapture & { liveCarried: Record<string, string>; useCache: boolean },
): Promise<ShellEnvironment> {
	const delta = options.useCache ? await cachedShellDelta(options) : null;
	const keyed =
		delta === null
			? await shellEnvironment(options, options.liveCarried)
			: applyShellEnvironmentDelta(unshimmed(options.liveCarried), delta, options.top);
	return { keyed, delta };
}

/**
 * What the shell sets over any caller's environment, from disk when valid, or null when only a live `nix develop`
 * reproduces it. A delta that names no checkout is kept for every checkout of the shell, such as each agent's worktree,
 * under a key without the checkout or the caller's `PATH`; one that does is kept for its checkout alone.
 */
export async function cachedShellDelta(options: ShellCapture & ShellPatience): Promise<DevShellEnvDelta | null> {
	// Inline Nix config can contain credentials.
	if (options.env.NIX_CONFIG !== undefined) return null;
	const sanitizedBase = sanitizeShellBase(options.env);
	const { PATH: _path, ...pathless } = sanitizedBase;
	const keys = {
		shared: devShellEnvKey(options.drvPath, null, pathless),
		checkout: devShellEnvKey(options.drvPath, options.top, sanitizedBase),
	};
	const cache = devShellEnvCache(options.env);
	try {
		const hit = (await cache.get(keys.shared)) ?? (await cache.get(keys.checkout));
		if (hit?.kind === "live") return null;
		// Nix keeps the shell closure reachable from this store path. Capture again if GC removed it.
		if (hit?.set.NIX_GCROOT && existsSync(hit.set.NIX_GCROOT)) {
			const shell = applyShellEnvironmentDelta(sanitizedBase, hit, options.top);
			if (!usesMbxHook(shell) || installedMbxShim(options.top, shell) === hit.mbxShim) return hit;
		}
		if (options.lockTimeoutMs !== 0) {
			cache.close?.();
			return shellTurn(options, keys.shared, () => cachedShellDelta({ ...options, lockTimeoutMs: 0 }));
		}

		// Capturing a shell can run for minutes. Reopen only when the resulting delta is ready to store.
		cache.close?.();
		const before = installedMbxShim(options.top, sanitizedBase);
		const captured = await shellEnvironment(options, sanitizedBase);
		// A hook exporting live-only values needs the original inputs and cannot share a disk entry. Marking the shell so
		// spares every later run, in any checkout, this capture.
		if (Object.keys(captured).some(isSensitiveOrEphemeralEnv)) {
			await cache.set(keys.shared, { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" });
			return null;
		}

		const delta = diffShellEnvironment(sanitizedBase, captured, options.top);
		const hasMbxHook = usesMbxHook(captured);
		if (hasMbxHook) delta.mbxShim = installedMbxShim(options.top, captured);
		// Setup may have changed during capture. Only record a stable answer from the stock hook.
		if (delta.set.NIX_GCROOT && (!hasMbxHook || before === delta.mbxShim))
			await cache.set(sharedShellEnvironment(delta, options.top) ? keys.shared : keys.checkout, delta);
		return delta;
	} finally {
		cache.close?.();
	}
}

/** One unit of a workspace task, a Cargo crate or a JS package, and what its tests read. */
export interface WorkspaceMember {
	name: string;
	/** Workspace members in its dependency closure, including itself, whose unit_inputs and unit_after it inherits. */
	units: string[];
	/** The directories, from the workspace root, whose files it reads, its own and those it depends on. */
	dirs: string[];
	/** The directories only its own tests read, such as its benchmarks. A change there selects no dependent. */
	local: string[];
	/**
	 * Its directory, where each member's own `isTestEntry` files reach no dependent, so that it reads none of another
	 * member's but those the task's inputs or unit_inputs name; null where a member's tests are its dependents' too.
	 */
	testsIn: string | null;
	/** Paths outside its directories it reads: files, directories, or an import's path without its extension. */
	reads: string[];
	/** Each registry, git, or lock package it depends on, as its digest names it. */
	packages: string[];
	/** Directories of path dependencies its workspace's listing leaves out, which no digest can name. */
	unlisted: string[];
}

/** A workspace task's unit: its kind, its member, and every directory a file belongs to a member of. */
export interface WorkspaceUnit {
	kind: WorkspaceKind;
	member: WorkspaceMember;
	dirs: readonly string[];
}

/** One crate of a Cargo workspace and everything its tests build from. */
export interface CargoCrate extends WorkspaceMember {
	name: string;
	/** Cargo's package ID, a spec `-p` takes even where a dependency from a registry shares the crate's name. */
	id: string;
	/**
	 * The directories, from the workspace root, of the crate and each path crate it depends on, with any directory
	 * outside them holding the source of a target that a dependent builds too, such as a library.
	 */
	dirs: string[];
	/**
	 * The directories only the crate's own tests read: its `benches/`, and any outside its directory holding only
	 * examples, benchmarks, tests, or binaries, which no dependent builds. A change there selects no dependent.
	 */
	local: string[];
	/** Each registry or git package it depends on, by name, version, source, and enabled features. */
	packages: string[];
	/**
	 * The directory of each path crate its closure declares that `cargo metadata` lists nowhere, such as an optional
	 * one only a task's `--features` enables on a crate outside the workspace, whose files no digest could name.
	 */
	unlisted: string[];
}

/** A workspace's crates, and every directory a file belongs to the crate of: path crates' own, members or not, and their targets'. */
export interface CargoWorkspace {
	crates: CargoCrate[];
	dirs: string[];
	/** Each registry or git package the resolve graph holds, by name, version, and source, as `Cargo.lock` names it. */
	locked: ReadonlySet<string>;
	/** The root manifest and every local package manifest, relative to the workspace root. */
	manifests: string[];
}

interface Metadata {
	workspace_root: string;
	workspace_members: string[];
	packages: {
		id: string;
		name: string;
		version: string;
		source: string | null;
		manifest_path: string;
		dependencies?: { kind: string | null; path?: string }[];
		targets?: { kind: string[]; src_path: string; name: string }[];
	}[];
	resolve: {
		nodes: { id: string; features: string[]; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
	};
}

/** Target kinds no dependent builds, whose sources a change can reach only their own crate's tests through. */
const LOCAL_KINDS = new Set(["example", "bench", "test", "bin"]);

/**
 * The crates of the workspace at `top`, from `cargo metadata --locked --format-version 1`'s output: each member,
 * the crates it depends on through every kind of dependency, and what those depend on to build, without their
 * dev-dependencies. A path crate or target source outside the repository is an error, since nothing would hash it.
 */
export function cargoWorkspace(output: string, top: string): CargoWorkspace {
	const metadata = JSON.parse(output) as Metadata;
	if (!Array.isArray(metadata.packages) || !Array.isArray(metadata.resolve?.nodes))
		throw new Error("cargo metadata printed no packages and resolve graph");
	if (relative(top, metadata.workspace_root) !== "")
		throw new Error(
			`workspace = "cargo" needs the Cargo workspace at the repository root, not ${metadata.workspace_root}`,
		);
	const packages = new Map(metadata.packages.map((each) => [each.id, each]));
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const inside = (path: string, what: string): string => {
		const found = relative(metadata.workspace_root, path);
		if (found.startsWith("..") || isAbsolute(found)) throw new Error(`${what} outside the repository, at ${path}`);
		return found.split(sep).join("/");
	};
	/** A path crate's directory, the target directories its dependents read, and those only its own tests read. */
	const layout = new Map<string, { dir: string; shared: string[]; local: string[] }>();
	const manifests = new Set(["Cargo.toml"]);
	for (const each of metadata.packages) {
		if (each.source !== null) continue;
		const manifest = inside(each.manifest_path, `crate ${each.name} is a path dependency`);
		manifests.add(manifest);
		const dir = manifest.slice(0, Math.max(0, manifest.lastIndexOf("/")));
		const shared = new Set<string>();
		const local = new Set<string>([dir === "" ? "benches" : `${dir}/benches`]);
		for (const target of each.targets ?? []) {
			const at = inside(dirname(target.src_path), `crate ${each.name} has the source of its target ${target.name}`);
			if (dir === "" || at === dir || at.startsWith(`${dir}/`)) continue;
			(target.kind.every((kind) => LOCAL_KINDS.has(kind)) ? local : shared).add(at);
		}
		layout.set(each.id, { dir, shared: [...shared], local: [...local] });
	}
	// A target directory inside another path crate's directory stays that crate's too, since a file belongs to the
	// longest directory holding it.
	const paths = [...layout.values()];
	for (const at of paths.flatMap(({ shared, local }) => [...shared, ...local])) {
		const under = (dir: string) => dir === "" || at === dir || at.startsWith(`${dir}/`);
		let container: (typeof paths)[number] | undefined;
		for (const each of paths)
			if (under(each.dir) && (container === undefined || each.dir.length > container.dir.length)) container = each;
		if (container === undefined) continue;
		const list = container.local.some(under) ? container.local : container.shared;
		if (!list.includes(at)) list.push(at);
	}
	// A path crate by its directory, so a declared path dependency the resolve graph has no edge to, such as an
	// optional one a task's feature flags enable on a crate outside the workspace while another crate needs it anyway,
	// still joins the closure.
	const byDir = new Map(
		metadata.packages.flatMap((each) => (each.source === null ? [[dirname(each.manifest_path), each.id]] : [])),
	);
	const members = new Set(metadata.workspace_members);
	const crates = metadata.workspace_members.map((member): CargoCrate => {
		const seen = new Set<string>();
		const unlisted = new Set<string>();
		const visit = (id: string, root: boolean) => {
			if (seen.has(id)) return;
			seen.add(id);
			for (const dep of nodes.get(id)?.deps ?? [])
				if (root || dep.dep_kinds.some((kind) => kind.kind !== "dev")) visit(dep.pkg, false);
			for (const dep of packages.get(id)!.dependencies ?? []) {
				// A crate outside the workspace builds without its dev-dependencies, which Cargo then leaves out.
				if (dep.path === undefined || (!root && dep.kind === "dev")) continue;
				const path = byDir.get(dep.path);
				if (path !== undefined) visit(path, false);
				else unlisted.add(relative(metadata.workspace_root, dep.path).split(sep).join("/"));
			}
		};
		visit(member, true);
		const dirs = new Set<string>();
		const external: string[] = [];
		for (const id of seen) {
			const path = layout.get(id);
			if (path !== undefined) {
				dirs.add(path.dir);
				for (const each of path.shared) dirs.add(each);
			} else {
				const { name, version, source } = packages.get(id)!;
				const features = [...(nodes.get(id)?.features ?? [])].sort().join(",");
				external.push(`${name} ${version} ${source} [${features}]`);
			}
		}
		const own = packages.get(member)!;
		return {
			name: own.name,
			id: own.id,
			units: [...seen].filter((id) => members.has(id)).map((id) => packages.get(id)!.name),
			dirs: [...dirs].sort(),
			local: [...layout.get(member)!.local].sort(),
			testsIn: null,
			reads: [],
			packages: external.sort(),
			unlisted: [...unlisted].sort(),
		};
	});
	const dirs = new Set<string>();
	for (const { dir, shared, local } of layout.values()) for (const each of [dir, ...shared, ...local]) dirs.add(each);
	return {
		crates: crates.sort((a, b) => (a.name < b.name ? -1 : 1)),
		dirs: [...dirs].sort(),
		locked: new Set(
			metadata.packages.flatMap(({ name, version, source }) =>
				source === null ? [] : [`${name} ${version} ${source}`],
			),
		),
		manifests: [...manifests].sort(),
	};
}

/** Bits of what a task's own patterns say of a path, the same for each of its units. */
const INVALIDATES = 1;
const INPUT = 2;
const EXCLUDED = 4;
const SELECTED = 8;

/**
 * Each task's patterns evaluated once per path, which every unit of a workspace task asks of every file: keyed by the
 * task and the `invalidate_all` list it was evaluated with. Both are keyed by identity, as a parsed manifest is never
 * mutated; a caller passing a fresh copy of `invalidate_all` for each unit stays correct but loses the reuse.
 */
const taskMatches = new WeakMap<ManifestTask, { invalidateAll: string[]; paths: Map<string, number> }>();

function taskFlags(task: ManifestTask, invalidateAll: string[]): (path: string) => number {
	let memo = taskMatches.get(task);
	if (memo?.invalidateAll !== invalidateAll) {
		memo = { invalidateAll, paths: new Map() };
		taskMatches.set(task, memo);
	}
	const { paths } = memo;
	return (path) => {
		let flags = paths.get(path);
		if (flags === undefined) {
			flags =
				(invalidateAll.some((pattern) => matches(pattern, path)) ? INVALIDATES : 0) |
				(task.inputs.some((pattern) => matches(pattern, path)) ? INPUT : 0) |
				(task.exclude.some((pattern) => matches(pattern, path)) ? EXCLUDED : 0) |
				(task.paths?.some((pattern) => matches(pattern, path)) ? SELECTED : 0);
			paths.set(path, flags);
		}
		return flags;
	};
}

/** Whether `path` is a `*.test.*` file, a test runner's entry file rather than a helper another package may import. */
export function isTestEntry(path: string): boolean {
	return /[^/]\.test\.[^/]+$/.test(path);
}

/** The longest of `path`'s proper ancestor directories in `dirs`, or undefined. */
function longestAncestor(dirs: ReadonlySet<string>, path: string): string | undefined {
	for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
		const dir = path.slice(0, at);
		if (dirs.has(dir)) return dir;
	}
	return undefined;
}

/**
 * Whether `task` reads the file at `path`, of Git mode `mode`, where `unit` names the crate or package of a workspace
 * task's unit: what its digest hashes, and, for a changed path, what selects the unit.
 */
export function reads(
	task: ManifestTask,
	invalidateAll: string[],
	unit: WorkspaceUnit | null,
): (path: string, mode: string) => boolean {
	const flagsOf = taskFlags(task, invalidateAll);
	if (unit === null)
		return (path) => {
			const flags = flagsOf(path);
			return (
				(flags & INVALIDATES) !== 0 ||
				((flags & EXCLUDED) === 0 && ((flags & (INPUT | SELECTED)) !== 0 || task.paths === null))
			);
		};
	const unitInputs = unit.member.units.flatMap((name) => task.unitInputs[name] ?? []);
	const all = new Set(unit.dirs);
	const { dirs, local, testsIn, reads } = unit.member;
	const owned = new Set([...dirs, ...local]);
	const named = new Set(reads);
	const shared = WORKSPACE_SHARED[unit.kind] as readonly string[];
	const locks = WORKSPACE_LOCKS[unit.kind] as readonly string[];
	const own = (path: string, mode: string, flags: number): boolean => {
		if ((flags & INPUT) !== 0 || unitInputs.some((pattern) => matches(pattern, path))) return true;
		if (shared.includes(path)) return true;
		// The member owning it, with `""` for a root package.
		const dir = longestAncestor(all, path) ?? (all.has("") ? "" : undefined);
		// Another member's test entry file, even one its sources name.
		if (testsIn !== null && dir !== undefined && dir !== testsIn && !local.includes(dir) && isTestEntry(path))
			return false;
		// A submodule holding one of the unit's directories or files, whose files Git lists only as its commit.
		if (mode === "160000" && [...dirs, ...local, ...reads].some((dir) => dir === path || dir.startsWith(`${path}/`)))
			return true;
		if (dir !== undefined && owned.has(dir)) return true;
		// A file its sources name outside its tree, such as another package's source or a fixture, or one under a
		// directory they name, or an import's file, which the source names without its extension.
		if (named.has(path) || named.has(path.replace(/\.[^./]*$/, "")) || longestAncestor(named, path) !== undefined)
			return true;
		// Outside the members, even where a root package owns it: a file the task's paths select, such as test
		// configuration. Workspace manifests and lockfiles have their own place in the cache key.
		return (dir === undefined || dir === "") && !locks.includes(path) && (flags & SELECTED) !== 0;
	};
	return (path, mode) => {
		const flags = flagsOf(path);
		return (flags & INVALIDATES) !== 0 || ((flags & EXCLUDED) === 0 && own(path, mode, flags));
	};
}

/**
 * The tasks that must pass before `task` runs `members`, its selected units, or a task without units: those it always
 * runs after, then those `unit_after` names for a member or a workspace dependency of one.
 */
export function producersOf(task: ManifestTask, members: readonly (WorkspaceMember | null)[]): Set<string> {
	const units = new Set(members.flatMap((member) => member?.units ?? []));
	return new Set([...task.after, ...[...units].flatMap((name) => task.unitAfter[name] ?? [])]);
}

/** The files `task` reads, where `unit` names the crate or package of a workspace task's unit, from `files`. */
export function inputFiles(
	task: ManifestTask,
	files: TreeFile[],
	invalidateAll: string[],
	unit: WorkspaceUnit | null,
): TreeFile[] {
	const read = reads(task, invalidateAll, unit);
	return files.filter((file) => read(file.path, file.mode));
}

/** Which of a workspace task's units a change to its lockfile reaches: every one, or those named. */
export type LockReach = { kind: "all" } | { kind: "units"; names: ReadonlySet<string> };

/** A lockfile change reaching every unit, as when the lockfile's base or format is unknown. */
export const EVERY_UNIT: LockReach = { kind: "all" };

/** Each workspace kind's lockfile, which selects only the units a `LockReach` names. */
const LOCKFILE = { cargo: "Cargo.lock", js: "bun.lock" } as const satisfies Record<WorkspaceKind, string>;

/**
 * Whether a change to `changed` can reach `unit`'s tests, through its files, an unlisted path dependency,
 * a shared workspace input, or its lockfile, which reaches the units `lock` names.
 */
export function unitSelected(
	task: ManifestTask,
	invalidateAll: string[],
	unit: WorkspaceUnit,
	changed: readonly string[],
	lock: LockReach = EVERY_UNIT,
	cargoRoots: readonly string[] = [],
): boolean {
	const read = reads(task, invalidateAll, unit);
	// A path dependency Cargo's metadata leaves out, such as one a feature flag enables, still reaches the crate.
	const unlisted = (path: string) =>
		unit.member.unlisted.some((dir) => path.startsWith(`${dir}/`)) &&
		!task.exclude.some((pattern) => matches(pattern, path));
	const locked = lock.kind === "all" || lock.names.has(unit.member.name);
	// A diff names a bumped submodule by its path alone, so each path is read as one might be.
	return changed.some(
		(path) =>
			(path === LOCKFILE[unit.kind] ? locked : workspaceRoot(unit.kind, path, cargoRoots)) ||
			read(path, "160000") ||
			unlisted(path),
	);
}

/** The units of `head` whose locked packages differ from the same unit's in `base`, or every one without a base. */
export function lockReach(head: readonly WorkspaceMember[], base: readonly WorkspaceMember[] | null): LockReach {
	if (base === null) return EVERY_UNIT;
	const before = new Map(base.map((member) => [member.name, JSON.stringify(member.packages)]));
	return {
		kind: "units",
		names: new Set(
			head.filter((member) => before.get(member.name) !== JSON.stringify(member.packages)).map(({ name }) => name),
		),
	};
}

/** The `Cargo.lock` formats read structurally, whose `[[package]]` entries are unique by name, version, and source. */
const CARGO_LOCK_VERSIONS: readonly unknown[] = [3, 4];

/**
 * Each `[[package]]` entry of a `Cargo.lock`'s text, serialized whole, by name, version, and source, or by name alone
 * for a path crate, and the rest, its format version included, serialized; null where it is missing, unparsed, or of
 * an unknown format.
 */
function cargoLockEntries(text: string | null): { entries: Map<string, string>; rest: string } | null {
	if (text === null) return null;
	let lock: Record<string, unknown>;
	try {
		lock = parseToml(text);
	} catch {
		return null;
	}
	const { package: packages = [], ...rest } = lock;
	if (!CARGO_LOCK_VERSIONS.includes(rest.version) || !Array.isArray(packages)) return null;
	const entries = new Map<string, string>();
	for (const entry of packages) {
		const { name, version, source } = entry as Record<string, unknown>;
		if (typeof name !== "string" || typeof version !== "string") return null;
		if (source !== undefined && typeof source !== "string") return null;
		const key = source === undefined ? name : `${name} ${version} ${source}`;
		if (entries.has(key)) return null;
		entries.set(key, JSON.stringify(entry));
	}
	return { entries, rest: JSON.stringify(rest) };
}

/**
 * The crates of `workspace` a change of `Cargo.lock` from `base` to `head`, its text at each (null where missing),
 * reaches: each whose closure holds a package entry added, removed, or changed, or a member whose own entry changed, or
 * that may build a path crate the metadata leaves out. A removed package reaches its former dependents through the
 * entry that depended on it, which changes too. Every crate where either side is unknown, other tables differ, or a
 * changed entry is a path crate outside the members or a package the resolve graph lacks, since the lockfile and the
 * metadata then disagree.
 */
export function cargoLockReach(base: string | null, head: string | null, workspace: CargoWorkspace): LockReach {
	const before = cargoLockEntries(base);
	const after = cargoLockEntries(head);
	if (before === null || after === null || before.rest !== after.rest) return EVERY_UNIT;
	const members = new Set(workspace.crates.map(({ name }) => name));
	const packages = new Set<string>();
	const units = new Set<string>();
	for (const key of new Set([...before.entries.keys(), ...after.entries.keys()])) {
		if (before.entries.get(key) === after.entries.get(key)) continue;
		if (!key.includes(" ")) {
			if (!members.has(key)) return EVERY_UNIT;
			units.add(key);
		} else if (after.entries.has(key) && !workspace.locked.has(key)) return EVERY_UNIT;
		else packages.add(key);
	}
	return {
		kind: "units",
		names: new Set(
			workspace.crates
				.filter(
					(crate) =>
						// A path dependency the metadata leaves out may use any package, which no closure here names.
						crate.unlisted.length > 0 ||
						crate.units.some((name) => units.has(name)) ||
						// Each names a package as `name version source [features]`.
						crate.packages.some((each) => packages.has(each.slice(0, each.lastIndexOf(" [")))),
				)
				.map(({ name }) => name),
		),
	};
}

/** The hex SHA-256 of `material`, which must serialize the same way for the same inputs. */
export function digest(material: unknown): string {
	return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

/** The cache's size bound; past it, the least recently used passes go first. */
const LIMIT = 256 * 1024 * 1024;

/** The dev-shell environment delta cache's size bound. */
const DEV_SHELL_ENV_LIMIT = 16 * 1024 * 1024;

/** Create and verify the private directory holding SQLite caches. */
function privateCacheRoot(env: NodeJS.ProcessEnv, reason: string): string {
	const directory = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const info = statSync(directory);
	if (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))
		throw new Error(`${directory} must belong to this user and be writable by no one else, since ${reason}`);
	return directory;
}

/**
 * This user's task cache, at `$XDG_CACHE_HOME/quest/tasks.sqlite`, else `~/.cache/quest/tasks.sqlite`. A pass it holds is
 * trusted as if the task ran, so it refuses a directory another user owns or can write.
 */
export function taskCache(env: NodeJS.ProcessEnv): DiskCache<TaskResult> {
	const root = privateCacheRoot(env, "quest test trusts every pass it holds");
	// An entry no current `quest` wrote fails to parse, which reads as a miss.
	return sqliteCache(join(root, "tasks.sqlite"), parseTaskResult, LIMIT, join(root, "tasks"));
}

/**
 * This user's dev-shell environment delta cache, at `$XDG_CACHE_HOME/quest/dev-shell-env.sqlite`, else
 * `~/.cache/quest/dev-shell-env.sqlite`. Entries hold only non-secret deltas and are trusted for keyed task execution, so
 * it refuses a directory another user owns or can write.
 */
export function devShellEnvCache(env: NodeJS.ProcessEnv): DiskCache<DevShellEnvEntry> {
	const root = privateCacheRoot(env, "quest test executes keyed tasks with the dev-shell environment it holds");
	return sqliteCache(
		join(root, "dev-shell-env.sqlite"),
		parseDevShellEnvEntry,
		DEV_SHELL_ENV_LIMIT,
		join(root, "dev-shell-env"),
	);
}
