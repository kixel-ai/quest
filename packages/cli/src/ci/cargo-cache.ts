import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ManifestTask } from "@kixel-ai/quest-core/manifest";
import { parseToml } from "@kixel-ai/quest-core/toml";
import type { TreeFile } from "./task-tree";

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
	"nostartfiles",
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
 * checkout, holds what each Cargo home found so a run reads the files once for all its tasks. A later cache check
 * still fingerprints the files themselves, so edits to them cannot reuse the earlier result.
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
 * Follow links one component at a time, including for missing files. This checks the parent before probing a child,
 * and lets selection see each link and target even when the last hop is dangling. Only a missing ordinary component
 * can mean an optional file is absent.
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
 * Key one config and its includes in discovery order. Selection uses the same walk, keeping paths even on failure and
 * continuing with readable siblings. Never put file contents or absolute paths in diagnostics.
 */
function cargoConfigTree(top: string, root: string, file: string, origin: string, paths?: Set<string>): CargoConfigs {
	const conservative = paths !== undefined;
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
			const hostConfig = depth === 0 && root !== top && !conservative;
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
			if (!conservative && (settings.resolver as Record<string, unknown> | undefined)?.["lockfile-path"] !== undefined)
				return OVERRIDDEN_LOCK;
			if (!conservative) {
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
					if (conservative) continue;
					return { uncached: `invalid include in Cargo configuration ${label}` };
				}
				// Keep the logical parent (even for a linked file). Cargo normalizes `..` before opening
				// an include, unless doing so would cross a directory link whose physical target differs.
				const rawChild = `${dirname(path)}${sep}${spec.path.split("/").join(sep)}`;
				const dotdot = spec.path.split(/[\\/]/).includes("..");
				const linkedParent = dotdot && hasLink(canonicalRoot, dirname(rawChild));
				if (linkedParent && !conservative) return invalid;
				const child = dotdot && !linkedParent ? relative(root, resolve(root, rawChild)) : rawChild;
				const failure = visit(child, spec.optional, depth + 1);
				if (failure && (!conservative || failure === INCLUDE_LIMIT)) return failure;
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
		if ("uncached" in tree) return null;
	}
	return [...paths].sort();
}

// Settings naming where Cargo writes, and aliases, whose commands the task's own inputs cover.
const CARGO_OUTPUT_KEYS = new Set(["alias", "build-dir", "dep-info-basedir", "include", "root", "target-dir"]);
/** Programs Cargo finds on `PATH` unless the value holds a separator. */
const CARGO_PROGRAM_KEYS = new Set([
	"linker",
	"runner",
	"rustc",
	"rustc-wrapper",
	"rustc-workspace-wrapper",
	"rustdoc",
]);
/** Settings holding a compiler's or linker's arguments, as one string split at spaces or an array of whole ones. */
const CARGO_FLAG_KEYS = new Set(["rustflags", "rustdocflags", "rustc-flags", "rustc-cdylib-link-arg"]);
/** Compiler flags whose operand, in the flag or after it, names no file. */
const FILELESS_FLAG = /^(?:-[ADFW]|--(?:allow|deny|forbid|warn|cfg|check-cfg|cap-lints|remap-path-prefix)(?=$|=))(.*)$/;

/**
 * Every part of the compiler or linker argument `flag` that may name a file, whichever flag it is: the operand joined
 * to a one-letter flag (`-Lvendor`), after an `=` (`native=vendor`), or between commas (`-Wl,-T,app.ld`). Most name
 * nothing, and only one that exists is keyed, so no list of the flags that take paths can fall behind the compiler's.
 */
function operands(flag: string): string[] {
	const found = new Set<string>();
	const visit = (text: string) => {
		if (text === "" || found.has(text)) return;
		found.add(text);
		const joined = /^(?:-[A-Za-z]|@)(.+)$/s.exec(text)?.[1];
		if (joined !== undefined) visit(joined);
		const equals = text.indexOf("=");
		if (equals >= 0) visit(text.slice(equals + 1));
		if (text.includes(",")) for (const part of text.split(",")) visit(part);
		// `link-args` holds several arguments, split at spaces, where a path in another may hold one.
		if (/\s/.test(text)) for (const part of text.split(/\s+/)) visit(part);
	};
	visit(flag);
	return [...found];
}

/** What the value of a flag setting may name, its string and array forms read alike. */
function flagPaths(value: unknown): string[] {
	const flags = typeof value === "string" ? value.split(/\s+/) : [value].flat();
	const paths: string[] = [];
	for (let at = 0; at < flags.length; at++) {
		const flag = flags[at];
		if (typeof flag !== "string") continue;
		const fileless = FILELESS_FLAG.exec(flag);
		if (fileless === null) paths.push(...operands(flag));
		else if (fileless[1] === "") at++;
	}
	return paths;
}

/** Every path the Cargo `settings` may name. */
function configPaths(settings: unknown, key = ""): string[] {
	if (CARGO_OUTPUT_KEYS.has(key)) return [];
	if (CARGO_FLAG_KEYS.has(key)) return flagPaths(settings);
	if (CARGO_PROGRAM_KEYS.has(key)) {
		// A runner or wrapper may be given arguments, which can name files too, as `qemu -L sysroot` does.
		const [program, ...args] = typeof settings === "string" ? settings.split(/\s+/) : [settings].flat();
		const named = typeof program === "string" && /[\\/]/.test(program) ? [program] : [];
		// A path may hold a space, so the whole value is tried as well.
		return [
			...named,
			...(typeof settings === "string" && /[\\/]/.test(settings) ? [settings] : []),
			...flagPaths(args),
		];
	}
	if (typeof settings === "string")
		return CARGO_PATH_KEYS.has(key) || (key === "target" && settings.endsWith(".json")) ? [settings] : [];
	if (Array.isArray(settings)) return settings.flatMap((each) => configPaths(each, key));
	if (settings !== null && typeof settings === "object")
		return Object.entries(settings).flatMap(([name, each]) => configPaths(each, name));
	return [];
}

/**
 * Each file the Cargo configuration names, such as a linker, a linker script, or a patch's directory, by path and
 * content, or why the digest cannot name one. One that does not exist is left out, so creating it changes the digest.
 */
export function cargoConfigInputs(
	top: string,
	configs: Exclude<CargoConfigs, { uncached: string }>,
	files: readonly TreeFile[],
): string[][] | { uncached: string } {
	const keyed = new Map<string, string>();
	for (const [, text, location] of configs) {
		if (text === null) continue;
		// Cargo resolves a setting's path from above the directory holding its file, and the compiler a flag's from where it
		// runs, so a path counts wherever it exists.
		const bases = new Set([top, ...(location ?? []).slice(1).map((dir) => dirname(dir))]);
		for (const path of new Set(configPaths(parseToml(text))))
			for (const base of bases) {
				const at = resolve(base, path);
				// A store path names its own content.
				if (at.startsWith("/nix/store/")) continue;
				const within = relative(top, at).split(sep).join("/");
				const outside = within === ".." || within.startsWith("../") || isAbsolute(within);
				const name = outside ? at : within;
				let info: Stats | undefined;
				try {
					info = statSync(at, { throwIfNoEntry: false });
				} catch {
					// A flag's text that is no path, such as one too long.
				}
				if (info === undefined) continue;
				if (info.isFile()) {
					keyed.set(name, createHash("sha256").update(readFileSync(at)).digest("hex"));
					continue;
				}
				const tracked = outside
					? []
					: files.filter(
							(file) =>
								within === "" ||
								file.path.startsWith(`${within}/`) ||
								// A submodule holding it, whose files Git lists only as its commit.
								(file.mode === "160000" && (file.path === within || within.startsWith(`${file.path}/`))),
						);
				if (tracked.length === 0)
					return { uncached: `its Cargo configuration names ${path}, whose files Git does not list` };
				for (const file of tracked) keyed.set(file.path, file.oid);
			}
	}
	return [...keyed].sort(([a], [b]) => (a < b ? -1 : 1));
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
 * A wrapper may run Cargo without naming it. Count Rust inputs as evidence only in a Cargo repository, since standalone
 * rustc and rustfmt never read Cargo's configuration.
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
